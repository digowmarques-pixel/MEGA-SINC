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
