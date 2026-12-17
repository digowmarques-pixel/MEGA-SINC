// Premiere Pro simulado para os testes do painel (host.jsx roda dentro de um vm).
// Reproduz as regras que importam:
//   - overwriteClip numa trilha de vídeo põe o áudio vinculado na trilha de áudio de
//     mesmo número, um canal por trilha;
//   - seq.clone() devolve true e a cópia vira a sequência ativa;
//   - Track.name é somente leitura (opcional), com setName pelo QE (opcional);
//   - QE: addTracks, removeEmpty*Tracks, razor por timecode.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const TICKS = 254016000000;

function makePremiere(files, opts) {
  opts = opts || {};
  const fps = opts.fps || 25;
  const P = { collisions: 0, clipReads: 0, razorCalls: [], fps };

  const projectItems = files.map((f, i) => {
    const spec = typeof f === "string" ? { path: f } : f;
    const p = spec.path;
    const isVideo = spec.video !== undefined ? spec.video : /\.(mov|mp4|mxf|xyz)$/i.test(p);
    return {
      name: path.basename(p), type: 1, nodeId: "n" + i, getMediaPath: () => p,
      setColorLabel(c) { this.color = c; }, isSequence: () => false,
      isOffline: () => !!spec.offline, hasProxy: () => !!spec.proxy,
      getProxyPath: () => spec.proxy || 0,
      isVideo, duration: spec.duration || 60,
      channels: spec.channels !== undefined ? spec.channels : (isVideo ? 4 : 1),
      // marcas de entrada/saída do Source Monitor (null = sem marca)
      inMark: spec.inMark !== undefined ? spec.inMark : null,
      outMark: spec.outMark !== undefined ? spec.outMark : null,
      // trilhas de áudio que o clipe ocupa numa sequência (como o Premiere informa)
      getAudioChannelMapping() {
        if (opts.noChannelMapping) { throw new Error("getAudioChannelMapping indisponível"); }
        return { audioClipsNumber: this.channels, audioChannelsType: 3 };
      },
      getInPoint() { return { seconds: this.inMark === null ? 0 : this.inMark }; },
      getOutPoint() { return { seconds: this.outMark === null ? this.duration : this.outMark }; },
      clearInPoint() { if (!spec.stubbornMarks) { this.inMark = null; } return 0; },
      clearOutPoint() { if (!spec.stubbornMarks) { this.outMark = null; } return 0; },
    };
  });

  function collection(arr) {
    const c = { get numItems() { return arr.length; }, get numTracks() { return arr.length; },
                get numSequences() { return arr.length; } };
    return new Proxy(c, { get: (t, k) => {
      if (typeof k === "string" && /^\d+$/.test(k)) {
        if (arr[+k] && arr[+k].projectItem) { P.clipReads++; }
        return arr[+k];
      }
      return t[k];
    } });
  }

  function trackItem(tr, pi, time, dur, extra) {
    const ti = Object.assign({ projectItem: pi, start: { seconds: time }, end: { seconds: time + dur },
                               inPoint: { seconds: 0 }, dur, name: pi ? pi.name : "Título",
                               disabled: false }, extra || {});
    ti.remove = () => { tr.items.splice(tr.items.indexOf(ti), 1); return 0; };
    return ti;
  }

  function makeTrack(kind, seqRef) {
    const items = [];
    const track = { kind, items, clips: collection(items) };
    let name = "";
    if (opts.readOnlyNames) {
      Object.defineProperty(track, "name", { get: () => name, enumerable: true });
      track._setName = (n) => { name = n; };
    } else {
      track.name = "";
    }
    track.overwriteClip = (pi, time) => {
      if (typeof time === "string") { time = Number(time) / TICKS; }       // ticks
      // como no Premiere: entra só o trecho entre as marcas de entrada e saída do clipe
      const tin = pi.getInPoint().seconds;
      const dur = pi.getOutPoint().seconds - tin;
      const place = (tr) => {
        for (const it of tr.items) {
          if (Math.min(it.start.seconds + it.dur, time + dur) - Math.max(it.start.seconds, time) > 0.01) {
            P.collisions++;
          }
        }
        tr.items.push(trackItem(tr, pi, time, dur, { inPoint: { seconds: tin } }));
      };
      if (kind === "V") {
        place(track);
        const k = seqRef.videoTracksArr.indexOf(track);
        for (let c = 0; c < pi.channels; c++) {
          const at = seqRef.audioTracksArr[k + c];
          if (!at) { throw new Error("faltam trilhas de áudio para " + pi.name); }
          place(at);
        }
      } else {
        const k = seqRef.audioTracksArr.indexOf(track);
        for (let c = 0; c < pi.channels; c++) { place(seqRef.audioTracksArr[k + c]); }
      }
      return true;
    };
    return track;
  }

  function makeSeq(id, name, nAudio) {
    const sq = { name, videoTracksArr: [], audioTracksArr: [], cloned: false };
    sq.videoTracks = collection(sq.videoTracksArr);
    sq.audioTracks = collection(sq.audioTracksArr);
    sq.sequenceID = id;
    sq.timebase = String(Math.round(TICKS / fps));
    sq.zeroPoint = String(Math.round((opts.zeroFrames || 0) * TICKS / fps));
    sq.videoDisplayFormat = opts.displayFormat || 101;
    sq.playhead = 0;
    sq.getPlayerPosition = () => ({ seconds: sq.playhead });
    sq.getSettings = () => ({ videoFrameRate: { seconds: 1 / fps }, videoDisplayFormat: sq.videoDisplayFormat });
    sq.videoTracksArr.push(makeTrack("V", sq));
    for (let i = 0; i < nAudio; i++) { sq.audioTracksArr.push(makeTrack("A", sq)); }
    sq.markers = {
      list: [],
      createMarker(t) { const m = { t, name: "", setColorByIndex() {} }; this.list.push(m); return m; },
      getFirstMarker() { return this.list[0]; },
      getNextMarker(m) { return this.list[this.list.indexOf(m) + 1]; },
      deleteMarker(m) { this.list.splice(this.list.indexOf(m), 1); },
    };
    return sq;
  }
  const seq = makeSeq("s1", opts.name || "Carnatal", 4);
  const sequences = [seq];

  const rootKids = projectItems.slice();
  const root = { type: 3, name: "root", children: collection(rootKids),
    createBin(n) { const b = { type: 2, name: n, children: collection([]) }; rootKids.push(b); return b; } };
  seq.projectItem = { getBin: () => root };

  const app = {
    version: opts.version || "25.1", enableQE() {},
    project: { name: "Job", rootItem: root, activeSequence: seq, sequences: collection(sequences),
      openSequence(id) {
        this.opened = id;
        this.activeSequence = sequences.find((x) => x.sequenceID === id) || this.activeSequence;
      },
      // como no Premiere: sequência com as configurações do 1º clipe, que já entra nela
      createNewSequenceFromClips(name, its, bin) {
        P.createdFromClips = (P.createdFromClips || 0) + 1;
        const first = its[0];
        const nested = !first.getMediaPath;                       // uma sequência (multicâmera)
        const ns = makeSeq("s" + (sequences.length + 1), name, nested ? 2 : Math.max(2, first.channels));
        ns.nestedOf = first; ns.bin = bin ? bin.name : "root";
        ns.projectItem = { getBin: () => bin || root, moveBin(b) { ns.bin = b.name; } };
        if (nested) {
          ns.videoTracksArr[0].items.push(trackItem(ns.videoTracksArr[0], first, 0, 60,
            { setMulticam(v) { this.mc = v; } }));
        } else if (first.isVideo) { ns.videoTracksArr[0].overwriteClip(first, 0); }
        else { ns.audioTracksArr[0].overwriteClip(first, 0); }
        sequences.push(ns); this.multicam = ns; return ns;
      },
      // importar arquivos (XML): o Premiere cria um clipe NOVO para cada arquivo citado
      importFiles(paths, quiet, bin) {
        P.importedFiles = (P.importedFiles || []).concat(paths);
        if (opts.importMakesSequence !== false) {
          const ns = makeSeq("s" + (sequences.length + 1), "importada", 2);
          sequences.push(ns);
        }
        return true;
      } },
  };
  if (opts.noCreateFromClips) { delete app.project.createNewSequenceFromClips; }
  seq.clone = () => {
    seq.cloned = (seq.cloned || 0) + 1;
    const c = { sequenceID: "s" + (sequences.length + 1), name: "Cópia de " + seq.name,
                videoTracksArr: [makeTrack("V", null)], audioTracksArr: [makeTrack("A", null)] };
    c.projectItem = { moveBin(b) { c.bin = b.name; } };
    sequences.push(c);
    app.project.activeSequence = c;           // no Premiere do usuário a cópia fica ativa
    return true;
  };

  const qe = { project: { getActiveSequence: () => {
    const s = app.project.activeSequence;
    const qtrack = (arr, t) => {
      const q = { razor(tc) {                                // navalha: corta no timecode
        P.razorCalls.push(tc);
        if (opts.razorBroken) { return; }
        const [h, m, sec, f] = tc.split(/[:;]/).map(Number);
        const x = h * 3600 + m * 60 + sec + f / fps;
        const tr = arr[t];
        const it = tr.items.find((c) => c.start.seconds < x - 1e-6 && c.end.seconds > x + 1e-6);
        if (!it) { return; }
        const b = trackItem(tr, it.projectItem, x, it.end.seconds - x, { name: it.name, disabled: it.disabled });
        it.end = { seconds: x }; it.dur = x - it.start.seconds;
        tr.items.push(b);
      } };
      if (opts.qeSetName) { q.setName = (n) => { arr[t]._setName ? arr[t]._setName(n) : (arr[t].name = n); }; }
      return q;
    };
    return {
      addTracks(nv, av, na) {
        if (opts.noAddTracks) { return; }
        for (let i = 0; i < nv; i++) { s.videoTracksArr.push(makeTrack("V", s)); }
        for (let i = 0; i < (na || 0); i++) { s.audioTracksArr.push(makeTrack("A", s)); }
      },
      removeEmptyVideoTracks() {
        for (let i = s.videoTracksArr.length - 1; i >= 0; i--) {
          if (!s.videoTracksArr[i].items.length) { s.videoTracksArr.splice(i, 1); }
        }
      },
      removeEmptyAudioTracks() {
        for (let i = s.audioTracksArr.length - 1; i >= 0; i--) {
          if (!s.audioTracksArr[i].items.length) { s.audioTracksArr.splice(i, 1); }
        }
        if (opts.removeEmptyBug) { s.audioTracksArr.pop(); }   // defeito relatado: some trilha com clipes
      },
      getAudioTrackAt(t) { return qtrack(s.audioTracksArr, t); },
      getVideoTrackAt(t) { return qtrack(s.videoTracksArr, t); },
    };
  } } };

  const ctx = vm.createContext({ app, qe });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../../premiere-panel/jsx/host.jsx"), "utf8"), ctx);

  Object.assign(P, { app, qe, seq, sequences, projectItems, ctx, makeTrack, trackItem,
    call(expr) { return JSON.parse(vm.runInContext(expr, ctx)); },
    apply(plan, keepBackup, freshBackup) {
      return JSON.parse(vm.runInContext(
        "MegaSinc.applyTimeline(" + JSON.stringify(JSON.stringify(plan)) + "," + (keepBackup ? "true" : "false") +
        "," + (freshBackup ? "true" : "false") + ")", ctx));
    },
    // usuário joga tudo em V1/A1, em ordem qualquer
    dumpAll(step) {
      let t = 0;
      for (const pi of projectItems.slice().reverse()) {
        if (pi.isVideo) { seq.videoTracksArr[0].overwriteClip(pi, t); } else { seq.audioTracksArr[0].overwriteClip(pi, t); }
        t += step || 70;
      }
      P.collisions = 0;
    },
    allItems() {
      return seq.videoTracksArr.concat(seq.audioTracksArr).reduce((a, tr) => a.concat(tr.items), []);
    },
  });
  return P;
}

module.exports = { makePremiere, TICKS };
