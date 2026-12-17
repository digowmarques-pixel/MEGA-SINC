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
    /* quantas trilhas de áudio o clipe ocupa ao ser colocado numa sequência (ex.: câmera
       com 4 canais = 4); -1 = o Premiere não informou */
    var ach = -1;
    try {
        var map = item.getAudioChannelMapping();
        if (map && typeof map.audioClipsNumber === "number") { ach = map.audioClipsNumber; }
    } catch (e3) { ach = -1; }
    out.push({ name: item.name, path: path, nodeId: item.nodeId, bin: binName || "", ach: ach });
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

/* Modo Projeto: cria uma sequência NOVA com os clipes que já estão no projeto — nada é
   importado, então o projeto não ganha cópias dos arquivos (o XML importado criava um
   clipe novo para cada arquivo). As configurações da sequência vêm do 1º clipe da lista
   (createNewSequenceFromClips, API oficial). Os clipes são posicionados depois, por
   applyTimeline, como no modo Timeline. */
MegaSinc.createSequenceFor = function (nodeIdsJson, seqName, binName) {
    try {
        var proj = app.project;
        if (!proj || typeof proj.createNewSequenceFromClips !== "function") {
            return MegaSinc.json({ ok: false, unsupported: true,
                                   error: "Este Premiere não cria sequências pelo painel." });
        }
        var ids = eval("(" + nodeIdsJson + ")");
        var items = {}, i;
        MegaSinc._indexItems(proj.rootItem, items);
        var first = null;
        for (i = 0; i < ids.length && !first; i++) { if (items[ids[i]]) { first = items[ids[i]]; } }
        if (!first) { return MegaSinc.fail("Os clipes selecionados não estão mais no projeto."); }
        var bin = MegaSinc._findBin(proj.rootItem, binName);
        if (!bin) {
            try { proj.rootItem.createBin(binName); } catch (eb) {}
            bin = MegaSinc._findBin(proj.rootItem, binName);
        }
        var before = {};
        for (i = 0; i < proj.sequences.numSequences; i++) { before[proj.sequences[i].sequenceID] = true; }
        var seq = proj.createNewSequenceFromClips(seqName, [first], bin || proj.rootItem);
        if (!seq || !seq.sequenceID) {
            seq = null;
            for (i = 0; i < proj.sequences.numSequences; i++) {
                if (!before[proj.sequences[i].sequenceID]) { seq = proj.sequences[i]; }
            }
        }
        if (!seq) { return MegaSinc.json({ ok: false, unsupported: true,
                                           error: "O Premiere não criou a sequência." }); }
        try { if (seq.name !== seqName) { seq.name = seqName; } } catch (en) {}
        proj.openSequence(seq.sequenceID);
        return MegaSinc.ok({ sequence: seq.name, sequenceId: seq.sequenceID, fps: MegaSinc._fps(seq) });
    } catch (e) { return MegaSinc.json({ ok: false, unsupported: true, error: String(e) }); }
};

/* Importa o XML gerado pelo motor, renomeia e abre a sequência criada. Só é usado se o
   Premiere não criar a sequência pelo painel (cria cópias dos clipes no projeto). */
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

MegaSinc.TICKS_PER_SECOND = 254016000000;

/* Quadros por segundo da sequência, pelo "timebase" (ticks por quadro, documentado). */
MegaSinc._fps = function (seq) {
    try {
        var tpf = Number(seq.timebase);
        if (tpf > 0) { return MegaSinc.TICKS_PER_SECOND / tpf; }
    } catch (e) {}
    try { return 1 / seq.getSettings().videoFrameRate.seconds; } catch (e2) {}
    return 0;
};

/* Clipes (únicos por arquivo) da sequência ativa, com a trilha onde estão.
   Também conta o que NÃO é mídia de arquivo (títulos, gráficos, camadas de ajuste,
   sequências aninhadas): esses itens não podem ser recriados pelo painel. */
MegaSinc.readTimeline = function () {
    try {
        var seq = app.project ? app.project.activeSequence : null;
        if (!seq) { return MegaSinc.fail("Abra a sequência com os clipes (jogue todos na timeline)."); }
        var out = [], byPath = {}, achTracks = {}, foreign = 0, foreignNames = [], pieces = 0;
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
                    var ti = clips[j], pi = ti.projectItem;
                    var path = "";
                    if (pi) { try { path = pi.getMediaPath(); } catch (e1) { path = ""; } }
                    if (!path) {
                        foreign++;
                        if (foreignNames.length < 5) { try { foreignNames.push(String(ti.name)); } catch (e5) {} }
                        continue;
                    }
                    var st = 0;
                    try { st = ti.start.seconds; } catch (e7) {}
                    if (byPath[path]) {
                        /* mesmo arquivo de novo, em outro ponto da timeline = cortado em
                           pedaços ou repetido (canais em outras trilhas têm o mesmo início) */
                        var seen = byPath[path];
                        if (seen.kind === kinds[k][0]) {
                            var key = String(Math.round(st * 50));
                            if (!seen.starts[key]) { seen.starts[key] = true; pieces++; }
                        }
                        continue;
                    }
                    var n = 0;
                    for (var t in (achTracks[pi.nodeId] || {})) { n++; }
                    byPath[path] = { kind: kinds[k][0], starts: {} };
                    byPath[path].starts[String(Math.round(st * 50))] = true;
                    var item = { name: pi.name, path: path, nodeId: pi.nodeId,
                                 track: kinds[k][0] + (i + 1), ach: n };
                    try { item.dur = ti.end.seconds - st; } catch (e2) {}
                    try { if (pi.isOffline && pi.isOffline()) { item.offline = true; } } catch (e3) {}
                    try {
                        if (pi.hasProxy && pi.hasProxy()) {
                            var px = pi.getProxyPath();
                            if (px && px !== "0") { item.proxy = String(px); }
                        }
                    } catch (e4) {}
                    out.push(item);
                }
            }
        }
        var res = { sequence: seq.name, sequenceId: seq.sequenceID, items: out,
                    foreign: foreign, foreignNames: foreignNames, pieces: pieces,
                    fps: MegaSinc._fps(seq) };
        try { res.appVersion = String(app.version); } catch (e6) {}
        return MegaSinc.ok(res);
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
MegaSinc.applyTimeline = function (planJson, keepBackup, freshBackup) {
    try {
        var plan = eval("(" + planJson + ")");
        var proj = app.project;
        var seq = proj.activeSequence;
        if (!seq) { return MegaSinc.fail("Nenhuma sequência aberta."); }
        var backup = "", backupId = "";
        if (keepBackup) {
            /* uma única cópia "(original)" por sequência, numa bin própria. Com
               freshBackup (a sequência tem cortes/itens que não voltam) e uma cópia antiga
               já existente, faz outra — "(original 2)", "(original 3)"... — para guardar
               o estado de agora, não o da primeira vez. */
            var origName = seq.name + " (original)", b;
            var has = function (nm) {
                for (var x = 0; x < proj.sequences.numSequences; x++) {
                    if (proj.sequences[x].name === nm) { return proj.sequences[x]; }
                }
                return null;
            };
            if (freshBackup && has(origName)) {
                var nb = 2;
                while (has(seq.name + " (original " + nb + ")") && nb < 500) { nb++; }
                origName = seq.name + " (original " + nb + ")";
            }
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
        MegaSinc._clearSyncMarkers(seq);
        var tracksOk = MegaSinc._ensureTracks(seq, plan.videoTracks, plan.audioTracks + 2);
        var placed = 0, failed = [], failedIds = {}, mismatches = [], partial = [], marksCleared = 0, i, p, pi;
        /* Posição exata no quadro: quadro × ticks-por-quadro da sequência. A folga de 1/4
           de tick faz o Premiere chegar ao mesmo valor arredondando ou truncando. */
        var tpf = 0;
        try { tpf = Number(seq.timebase) || 0; } catch (et) { tpf = 0; }
        var secOf = function (it) {
            if (tpf > 0 && typeof it.frame === "number") {
                return (it.frame * tpf + 0.25) / MegaSinc.TICKS_PER_SECOND;
            }
            return it.time;
        };
        /* 1) vídeo (o áudio vinculado vai junto para A(mesmo número)) */
        for (i = 0; i < plan.items.length; i++) {
            p = plan.items[i];
            pi = items[p.nodeId];
            p.sec = secOf(p);
            if (!pi) { failed.push(p.name); failedIds[p.nodeId] = true; continue; }
            var tracks = p.kind === "video" ? seq.videoTracks : seq.audioTracks;
            var idx = p.kind === "video" ? p.track : p.atrack;
            if (idx >= tracks.numTracks) { failed.push(p.name); failedIds[p.nodeId] = true; continue; }
            if (MegaSinc._clearMarks(pi)) { marksCleared++; }
            try { tracks[idx].overwriteClip(pi, p.sec); placed++; }
            catch (e1) { failed.push(p.name); failedIds[p.nodeId] = true; }
        }
        /* 2) conferência: cada clipe na trilha e no tempo planejados, e inteiro (um
              subclipe ou um clipe com marcas que não deu para limpar entra cortado, e aí a
              posição calculada para o início do arquivo não vale) */
        for (i = 0; i < plan.items.length; i++) {
            p = plan.items[i];
            if (!items[p.nodeId] || failedIds[p.nodeId]) { continue; }
            var got = p.kind === "video" ? MegaSinc._find(seq.videoTracks, p.track, p.nodeId, p.sec)
                                         : MegaSinc._find(seq.audioTracks, p.atrack, p.nodeId, p.sec);
            if (got && !p.unsynced && p.duration > 0) {
                try {
                    if (got.end.seconds - got.start.seconds < p.duration * 0.98 - 0.5) { partial.push(p.name); }
                } catch (ep) {}
            }
            if (p.kind === "video") {
                if (!MegaSinc._find(seq.videoTracks, p.track, p.nodeId, p.sec)) {
                    mismatches.push(p.name + ": vídeo em V" + (MegaSinc._whereIs(seq.videoTracks, p.nodeId, p.sec) + 1) +
                                    " (esperado V" + (p.track + 1) + ")");
                } else if (p.ach > 0 && !MegaSinc._find(seq.audioTracks, p.atrack, p.nodeId, p.sec)) {
                    mismatches.push(p.name + ": áudio em A" + (MegaSinc._whereIs(seq.audioTracks, p.nodeId, p.sec) + 1) +
                                    " (esperado A" + (p.atrack + 1) + ")");
                }
            } else if (!MegaSinc._find(seq.audioTracks, p.atrack, p.nodeId, p.sec)) {
                mismatches.push(p.name + ": áudio em A" + (MegaSinc._whereIs(seq.audioTracks, p.nodeId, p.sec) + 1) +
                                " (esperado A" + (p.atrack + 1) + ")");
            }
        }
        /* 3) marcar os não sincronizados */
        var unsynced = 0;
        for (i = 0; i < plan.items.length; i++) {
            p = plan.items[i];
            if (!p.unsynced) { continue; }
            unsynced++;
            var ti = p.kind === "video" ? MegaSinc._find(seq.videoTracks, p.track, p.nodeId, p.sec)
                                        : MegaSinc._find(seq.audioTracks, p.atrack, p.nodeId, p.sec);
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
            for (var b2 = 0; b2 < plan.camBlocks.length; b2++) {
                var blk = plan.camBlocks[b2];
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
        /* 5) remover trilhas vazias (câmeras sobem para V1, V2...). O QE não é oficial:
           conferimos se nenhum clipe sumiu junto. */
        var compacted = false, emptyA = [], lost = 0;
        for (i = 0; i < seq.audioTracks.numTracks; i++) {
            emptyA.push(seq.audioTracks[i].clips.numItems === 0);
        }
        var clipsBefore = MegaSinc._countClips(seq);
        try {
            MegaSinc._activate(seq);
            app.enableQE();
            var qs = qe.project.getActiveSequence();
            qs.removeEmptyVideoTracks();
            qs.removeEmptyAudioTracks();
            compacted = true;
        } catch (e7) { compacted = false; }
        var clipsAfter = MegaSinc._countClips(seq);
        if (clipsAfter < clipsBefore) { lost = clipsBefore - clipsAfter; }
        /* 6) nomes das trilhas (a API oficial é só leitura; tenta também pelo QE) */
        var vn = plan.videoNames || [], an = plan.audioTrackNames || [], anFinal = [];
        for (i = 0; i < emptyA.length; i++) {
            if (compacted && emptyA[i]) { continue; }      /* trilha removida */
            anFinal.push(an[i] || "");
        }
        var named = MegaSinc._nameTracks(seq, vn, anFinal);
        if (unsynced && plan.unsyncedAt > 0) {
            try {
                var m = seq.markers.createMarker(plan.unsyncedAt);
                m.name = MegaSinc.MARK + " (" + unsynced + ")";
                m.comments = "Clipes que o Mega Sinc n\u00e3o conseguiu sincronizar.";
                try { m.setColorByIndex(1); } catch (e4) {}
            } catch (e5) {}
        }
        var ver = "";
        try { ver = String(app.version); } catch (e10) {}
        return MegaSinc.ok({ sequence: seq.name, sequenceId: seq.sequenceID, placed: placed,
                             failed: failed, backup: backup, backupId: backupId,
                             tracksOk: tracksOk, mismatches: mismatches, compacted: compacted,
                             trimmed: trimmed, channelsRemoved: chRemoved, lost: lost,
                             named: named, appVersion: ver, partial: partial,
                             marksCleared: marksCleared });
    } catch (e) { return MegaSinc.fail(e); }
};

/* O Premiere insere só o trecho entre as marcas de entrada/saída do clipe (as do Source
   Monitor). Para o clipe entrar inteiro — a posição calculada é a do início do arquivo —
   as marcas são limpas antes. Devolve true se havia marcas. */
MegaSinc._clearMarks = function (pi) {
    var had = false;
    try {
        var i0 = pi.getInPoint().seconds, o0 = pi.getOutPoint().seconds;
        pi.clearInPoint();
        pi.clearOutPoint();
        var i1 = pi.getInPoint().seconds, o1 = pi.getOutPoint().seconds;
        had = (i0 > i1 + 0.001) || (o0 < o1 - 0.001);
    } catch (e) {
        try { pi.clearInPoint(); pi.clearOutPoint(); } catch (e2) {}
    }
    return had;
};

MegaSinc.MARK = "\u2716 N\u00e3o sincronizados";

/* Apaga os marcadores "✖ Não sincronizados" de uma aplicação anterior (cada ajuste ao
   vivo reaplica o plano; sem isto os marcadores se acumulavam). */
MegaSinc._clearSyncMarkers = function (seq) {
    var removed = 0;
    try {
        var mk = seq.markers, list = [], m = mk.getFirstMarker(), guard = 0;
        while (m && guard++ < 5000) {
            var nm = "";
            try { nm = String(m.name); } catch (e1) {}
            if (nm.indexOf(MegaSinc.MARK) === 0) { list.push(m); }
            m = mk.getNextMarker(m);
        }
        for (var i = 0; i < list.length; i++) {
            try { mk.deleteMarker(list[i]); removed++; } catch (e2) {}
        }
    } catch (e) {}
    return removed;
};

MegaSinc._countClips = function (seq) {
    var n = 0, x;
    try {
        for (x = 0; x < seq.videoTracks.numTracks; x++) { n += seq.videoTracks[x].clips.numItems; }
        for (x = 0; x < seq.audioTracks.numTracks; x++) { n += seq.audioTracks[x].clips.numItems; }
    } catch (e) {}
    return n;
};

/* Dá nome às trilhas. Track.name é somente leitura na API oficial; quando a atribuição
   não pega, tenta o setName do QE. Devolve true se todos os nomes ficaram aplicados. */
MegaSinc._nameTracks = function (seq, vn, an) {
    var ok = 0, total = 0, i, qs = null;
    try { app.enableQE(); qs = qe.project.getActiveSequence(); } catch (e) { qs = null; }
    var setOne = function (track, isVideo, idx, name) {
        if (!name) { return; }
        total++;
        var cur = "";
        try { track.name = name; } catch (e1) {}
        try { cur = String(track.name); } catch (e2) {}
        if (cur === name) { ok++; return; }
        try {
            var qt = isVideo ? qs.getVideoTrackAt(idx) : qs.getAudioTrackAt(idx);
            if (qt && qt.setName) { qt.setName(name); }
        } catch (e3) {}
        try { cur = String(track.name); } catch (e4) {}
        if (cur === name) { ok++; }
    };
    for (i = 0; i < vn.length && i < seq.videoTracks.numTracks; i++) {
        setOne(seq.videoTracks[i], true, i, vn[i]);
    }
    for (i = 0; i < an.length && i < seq.audioTracks.numTracks; i++) {
        setOne(seq.audioTracks[i], false, i, an[i]);
    }
    return total > 0 && ok === total;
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

/* Timecodes candidatos de um instante (s) para a navalha do QE, no formato de exibição
   da sequência: considera o início da sequência (zeroPoint) e o drop-frame (29,97/59,94). */
MegaSinc._timecodes = function (seq, sec) {
    var fps = MegaSinc._fps(seq);
    if (!fps) { return []; }
    var nominal = Math.round(fps), tpf = MegaSinc.TICKS_PER_SECOND / fps, zero = 0, fmt = 0;
    try { zero = Number(seq.zeroPoint) || 0; } catch (e) { zero = 0; }
    try { fmt = Number(seq.videoDisplayFormat) || 0; } catch (e2) { fmt = 0; }
    if (!fmt) { try { fmt = Number(seq.getSettings().videoDisplayFormat) || 0; } catch (e3) { fmt = 0; } }
    var frames = Math.round(sec * fps) + Math.round(zero / tpf);
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    var tc = function (fr, sep) {
        var f = fr % nominal, tot = Math.floor(fr / nominal);
        return pad(Math.floor(tot / 3600)) + sep + pad(Math.floor(tot / 60) % 60) + sep + pad(tot % 60) + sep + pad(f);
    };
    var dropFrames = function (fr) {          /* número do quadro -> rótulo drop-frame */
        var dropN = nominal === 60 ? 4 : 2;
        var per10 = nominal * 600 - dropN * 9, perMin = nominal * 60 - dropN;
        var d = Math.floor(fr / per10), m = fr % per10;
        if (m > dropN) { return fr + dropN * 9 * d + dropN * Math.floor((m - dropN) / perMin); }
        return fr + dropN * 9 * d;
    };
    var ntsc = Math.abs(fps - nominal) > 0.001 && (nominal === 30 || nominal === 60);
    if (fmt === 102 || fmt === 106) { return [tc(dropFrames(frames), ";")]; }
    if (ntsc && !fmt) { return []; }           /* não dá para saber se é drop: não corta */
    if (ntsc) { return [tc(frames, ":")]; }    /* 29,97/59,94 non-drop: ";" seria lido como drop */
    return [tc(frames, ":"), tc(frames, ";")];
};

/* Corta (navalha do QE) o áudio dos gravadores nas bordas dos trechos com vídeo e apaga
   o que fica fora deles. Só apaga numa trilha quando TODOS os cortes dela deram certo:
   sem o corte, apagar removeria o clipe inteiro. Devolve quantos pedaços foram removidos
   (ou null se o Premiere não permitir nesta versão/sequência). */
MegaSinc._trimToVideo = function (seq, plan) {
    try {
        MegaSinc._activate(seq);
        app.enableQE();
        var qs = qe.project.getActiveSequence();
        var fps = MegaSinc._fps(seq);
        if (!fps) { return null; }
        var iv = MegaSinc._videoIntervals(plan);
        var limit = plan.unsyncedAt > 0 ? plan.unsyncedAt - 0.01 : 1e12;
        var removed = 0, failedTracks = 0, slack = 1.5 / fps;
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
            var qt = qs.getAudioTrackAt(t), cutsOk = true;
            for (var u = 0; u < cuts.length; u++) {
                var n0 = track.clips.numItems, cands = MegaSinc._timecodes(seq, cuts[u]);
                for (var w = 0; w < cands.length && track.clips.numItems === n0; w++) {
                    try { qt.razor(cands[w]); } catch (er) {}
                }
                if (track.clips.numItems === n0) { cutsOk = false; }
            }
            if (!cutsOk) { failedTracks++; continue; }
            for (var r = track.clips.numItems - 1; r >= 0; r--) {
                var cc = track.clips[r], c0 = cc.start.seconds, c1 = cc.end.seconds;
                if ((c0 + c1) / 2 >= limit) { continue; }
                var covered = 0;
                for (var q = 0; q < iv.length; q++) {
                    covered += Math.max(0, Math.min(c1, iv[q][1]) - Math.max(c0, iv[q][0]));
                }
                if (covered <= slack) { try { cc.remove(false, false); removed++; } catch (e1) {} }
            }
        }
        return (failedTracks && !removed) ? null : removed;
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
