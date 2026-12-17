"""Interface de linha de comando.

Exemplos:
  megasinc sync /pasta/do/job --fcpxml job.fcpxml --xml job.xml
  megasinc sync --track "Cam A" a1.mov a2.mov --track Zoom zoom.wav --reference Zoom --xml out.xml
"""
from __future__ import annotations

import argparse
import os
import json
import sys
import threading
from pathlib import Path

from . import APP_NAME, __version__
from .engine import SyncEngine, SyncOptions
from .export import (export_csv, export_drift_corrected, export_fcpxml,
                     export_fcpxml_multicam, export_json,
                     export_replaced_audio, export_xmeml)
from .media import Cancelled, bind_children_to_process, describe_tools, parse_fps_string
from .project import GROUP_MODES, Project, Status
from .timeline import build_timeline


def _progress_printer():
    last = [-1]

    def cb(frac: float, msg: str) -> None:
        pct = int(frac * 100)
        if pct != last[0]:
            last[0] = pct
            sys.stderr.write(f"\r[{pct:3d}%] {msg[:70]:<70}")
            sys.stderr.flush()
    return cb


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="megasinc",
                                 description=f"{APP_NAME} {__version__} — sincronização multicâmera por áudio")
    ap.add_argument("--version", action="version", version=__version__)
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("gui", help="abre a interface gráfica")
    sub.add_parser("info", help="mostra onde está o FFmpeg")
    ip = sub.add_parser("install-panel", help="instala o painel do Premiere Pro")
    ip.add_argument("--uninstall", action="store_true", help="remove o painel")
    ip.add_argument("--machine", action="store_true", help="saída JSON")
    ip.add_argument("--if-outdated", action="store_true",
                    help="só atualiza um painel já instalado e mais antigo")
    pp = sub.add_parser("prepare", help="analisa o áudio em segundo plano (cache)")
    pp.add_argument("inputs", nargs="*", help="arquivos ou pastas")
    pp.add_argument("--list", metavar="ARQ.txt", help="um caminho por linha")
    pp.add_argument("--machine", action="store_true", help="saída JSON por linha")
    pp.add_argument("--workers", type=int, default=2)
    pp.add_argument("--background", action="store_true",
                    help="modo leve: um arquivo por vez, prioridade mínima e leitura limitada")
    pp.add_argument("--speed", choices=["light", "normal", "fast"], default="normal",
                    help="limite de leitura no modo --background (padrão: normal)")
    cp = sub.add_parser("cache", help="tamanho ou limpeza da análise salva")
    cp.add_argument("--clear", action="store_true", help="apaga a análise salva")
    cp.add_argument("--machine", action="store_true", help="saída JSON")
    s = sub.add_parser("sync", help="sincroniza arquivos e exporta")
    s.add_argument("inputs", nargs="*", help="arquivos ou pastas")
    s.add_argument("--list", metavar="ARQ.txt",
                   help="arquivo de texto com um caminho de mídia por linha")
    s.add_argument("--machine", action="store_true",
                   help="saída para integração (painel do Premiere): uma linha JSON por "
                        "evento no stdout (progress, log, result)")
    s.add_argument("--track", "-t", nargs="+", action="append", metavar=("NOME", "ARQUIVO"),
                   help="define uma faixa manualmente: --track 'Cam A' a.mov b.mov")
    s.add_argument("--group", choices=list(GROUP_MODES), default="auto",
                   help="agrupamento automático das entradas soltas (padrão: auto)")
    s.add_argument("--reference", "-r", help="nome da faixa de referência")
    s.add_argument("--channel", action="append", metavar="FAIXA=N",
                   help="usa só o canal N do áudio da faixa na análise (ex.: --channel 'Cam A=2')")
    s.add_argument("--fps", help="quadros/s da timeline (ex.: 23.976, 25, 29.97). Padrão: auto")
    s.add_argument("--clock", choices=["video", "reference"], default="video",
                   help="relógio da timeline: câmeras (video) ou faixa de referência")
    s.add_argument("--method", choices=["audio", "timecode", "hybrid"], default="audio",
                   help="sincronizar por áudio, timecode ou ambos (hybrid)")
    s.add_argument("--no-clock", action="store_true",
                   help="não usar o horário de gravação das câmeras")
    s.add_argument("--same-track", action="store_true", help="compara clipes da mesma faixa")
    s.add_argument("--min-score", type=float, default=SyncOptions.min_score,
                   help="limiar de confiança (padrão: %(default)s)")
    s.add_argument("--name", default="Mega Sinc", help="nome da sequência")
    s.add_argument("--fcpxml", help="exporta FCPXML (Final Cut / DaVinci)")
    s.add_argument("--fcpxml-version", default="1.10", choices=["1.8", "1.9", "1.10", "1.11"])
    s.add_argument("--xml", help="exporta XML FCP7 (Premiere / DaVinci)")
    s.add_argument("--multicam", metavar="ARQ.fcpxml",
                   help="exporta clipe multicâmera (Final Cut Pro / DaVinci Resolve)")
    s.add_argument("--mute-camera-audio", action="store_true",
                   help="desativa o áudio das câmeras nos XMLs (fica só o do gravador)")
    s.add_argument("--csv", help="exporta relatório CSV")
    s.add_argument("--json", help="exporta relatório JSON")
    s.add_argument("--drift-fix", metavar="PASTA",
                   help="gera WAVs com drift corrigido e usa-os nos XMLs")
    s.add_argument("--replace-audio", metavar="PASTA",
                   help="gera vídeos com o áudio da faixa de referência sincronizado")
    s.add_argument("--master", help="faixa de áudio usada em --replace-audio (padrão: referência)")
    s.add_argument("--include-unsynced", action="store_true",
                   help="coloca os não sincronizados no fim da timeline")
    return ap


def _emit(obj: dict) -> None:
    # ASCII puro: no Windows o console não é UTF-8 e os acentos chegavam quebrados
    sys.stdout.write(json.dumps(obj, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def run_sync(args) -> int:
    machine = bool(getattr(args, "machine", False))
    if machine:
        bind_children_to_process()      # se o painel encerrar este processo, o ffmpeg vai junto
    # no modo máquina o stdout é só JSON; mensagens humanas vão para o stderr
    say = (lambda *a: print(*a, file=sys.stderr)) if machine else print
    if machine:
        progress_cb = lambda f, m: _emit({"type": "progress", "f": round(f, 4), "msg": m})
        log_cb = lambda m: _emit({"type": "log", "msg": m})
    else:
        progress_cb = _progress_printer()
        log_cb = lambda m: print("\n" + m, file=sys.stderr)
    project = Project()
    inputs = list(args.inputs or [])
    listed: list[str] = []
    named: dict[str, list[str]] = {}
    if getattr(args, "list", None):
        # uma mídia por linha; "FAIXA<tab>caminho" força a faixa (ex.: bins do Premiere)
        with open(args.list, encoding="utf-8-sig") as f:
            for ln in f:
                ln = ln.rstrip("\r\n")
                if not ln.strip():
                    continue
                if "\t" in ln:
                    track, _, path = ln.partition("\t")
                    named.setdefault(track.strip() or "Faixa", []).append(path.strip())
                else:
                    listed.append(ln.strip())
    if inputs:
        project.add_paths(inputs, args.group)
    if listed:
        # arquivos da lista entram sempre (offline ou de extensão desconhecida viram
        # "erro" no resultado em vez de sumirem)
        project.add_paths(listed, args.group, explicit=True)
    for name, files in named.items():
        tr = project.track(name) or project.add_track(name)
        for c in project.add_paths(files, "single", explicit=True):
            project.move_clip(c, tr.name)
    for spec in args.track or []:
        name, files = spec[0], spec[1:]
        tr = project.track(name) or project.add_track(name)
        for c in project.add_paths(files, "single"):
            project.move_clip(c, tr.name)
    project.remove_empty_tracks()
    if not project.all_clips():
        if machine:
            _emit({"type": "error", "msg": "Nenhum arquivo de mídia encontrado."})
        print("Nenhum arquivo de mídia encontrado.", file=sys.stderr)
        return 2
    if args.reference:
        if not project.track(args.reference):
            print(f"Faixa '{args.reference}' não existe. Faixas: "
                  f"{', '.join(t.name for t in project.tracks)}", file=sys.stderr)
            return 2
        project.reference = args.reference

    for spec in args.channel or []:
        name, _, n = spec.rpartition("=")
        tr = project.track(name)
        if tr is None or not n.isdigit():
            print(f"--channel inválido: {spec}", file=sys.stderr)
            return 2
        tr.audio_channel = int(n)
    say("Faixas:")
    for t in project.tracks:
        say(f"  {t.name}: {len(t.clips)} arquivo(s)")
    opts = SyncOptions(min_score=args.min_score, compare_same_track=args.same_track,
                       timeline_clock=args.clock, method=args.method,
                       use_clock=not args.no_clock)
    cancel = threading.Event()
    eng = SyncEngine(project, opts, progress=progress_cb, log=log_cb, cancel=cancel)
    try:
        rep = eng.run()
    except KeyboardInterrupt:
        cancel.set()
        print("\nCancelado.", file=sys.stderr)
        return 130
    except Cancelled:
        return 130
    except Exception as e:  # noqa: BLE001
        if machine:
            _emit({"type": "error", "msg": str(e)})
            return 1
        raise
    sys.stderr.write("\n")

    fps = parse_fps_string(args.fps) if args.fps else None
    say(f"\n{'Faixa':<18} {'Arquivo':<32} {'Posição (s)':>12} {'Conf.':>6} {'Drift':>9}  Status")
    synced = [c for c in project.all_clips() if c.is_synced]
    base = min((c.placement() for c in synced), default=0.0)
    for t in project.tracks:
        for c in t.clips:
            pos = f"{c.placement() - base:12.4f}" if c.is_synced else f"{'—':>12}"
            drift = f"{c.drift * 1e6:+7.1f}ppm" if c.drift_reliable and c.drift else f"{'':>9}"
            conf = f"{c.confidence:6.1f}" if c.status == Status.SYNCED else f"{'':>6}"
            say(f"{t.name[:18]:<18} {c.name[:32]:<32} {pos} {conf} {drift}  {c.status}"
                + (f" ({c.message})" if c.message else ""))
    for w in rep.warnings:
        say("Aviso:", w)

    corrected = {}
    if args.drift_fix:
        corrected = export_drift_corrected(project, args.drift_fix, progress=progress_cb,
                                           log=log_cb)
        sys.stderr.write("\n")
    tl = build_timeline(project, fps, args.name, corrected, args.include_unsynced)
    if args.fcpxml:
        export_fcpxml(tl, args.fcpxml, version=args.fcpxml_version,
                      mute_camera_audio=args.mute_camera_audio)
        say(f"FCPXML: {args.fcpxml}")
    if args.xml:
        export_xmeml(tl, args.xml, mute_camera_audio=args.mute_camera_audio)
        say(f"XML (Premiere/FCP7): {args.xml}")
    if args.multicam:
        ref = project.reference_track()
        export_fcpxml_multicam(tl, args.multicam, version=args.fcpxml_version,
                               audio_track=ref.name if ref and not ref.has_video else None)
        say(f"Multicâmera (FCPXML): {args.multicam}")
    if args.csv:
        export_csv(project, args.csv, tl.fps)
        say(f"CSV: {args.csv}")
    if args.json:
        export_json(project, args.json, tl.fps)
        say(f"JSON: {args.json}")
    if args.replace_audio:
        ref = args.master or (project.reference_track().name if project.reference_track() else None)
        if ref:
            files = export_replaced_audio(project, ref, args.replace_audio,
                                          progress=_progress_printer(),
                                          log=lambda m: print("\n" + m, file=sys.stderr))
            sys.stderr.write("\n")
            print(f"{len(files)} vídeo(s) exportado(s) em {Path(args.replace_audio)}")
    if machine:
        # organização da timeline (só sincronizados) para o painel montar a sequência
        tl_sync = build_timeline(project, fps, args.name, corrected, False)
        _emit({"type": "result", "version": __version__,
               "synced": rep.synced, "total": len(project.all_clips()),
               "unsynced": rep.unsynced, "errors": rep.errors, "warnings": rep.warnings,
               "xml": args.xml, "fps": str(tl.fps),
               "tracks": [{"name": tr.name, "is_video": tr.is_video, "lanes": tr.lanes}
                          for tr in tl_sync.tracks],
               "timeline": [{"path": it.clip.path, "track": it.track, "lane": it.lane,
                             "start": round(it.start, 6), "duration": round(it.duration, 6),
                             "has_video": bool(it.info.has_video)} for it in tl_sync.items],
               "clips": [
                   {"path": c.path, "name": c.name, "track": t.name, "status": c.status,
                    "message": c.message, "synced": c.is_synced, "estimated": c.estimated,
                    "position": round(c.placement() - base, 6) if c.is_synced else None,
                    "duration": round(c.duration, 6), "has_video": bool(c.has_video),
                    "confidence": round(c.confidence, 1), "audio_tracks": _premiere_audio_tracks(c)}
                   for t in project.tracks for c in t.clips]})
    return 0 if rep.synced > 0 else 1


def _premiere_audio_tracks(c) -> int:
    """Quantas trilhas de áudio o clipe ocupa no Premiere com o mapeamento padrão ("usar
    arquivo"): uma por trilha de áudio do arquivo, ou, numa trilha só com mais de 2 canais,
    uma por canal. Só é usado se o painel não conseguir perguntar ao próprio Premiere."""
    info = getattr(c, "info", None)
    if info is None or not info.has_audio:
        return 0
    if info.audio_streams > 1:
        return info.audio_streams
    return info.audio_channels if info.audio_channels > 2 else 1


def _low_priority(background: bool = False) -> None:
    """Análise em segundo plano não deve pesar no Premiere. (Sem o modo
    PROCESS_MODE_BACKGROUND_BEGIN do Windows: ele limita a memória do processo a 32 MB
    e deixa a análise até centenas de vezes mais lenta. A prioridade de disco baixa é
    aplicada direto no ffmpeg, que é quem lê a mídia.)"""
    try:
        if sys.platform == "win32":
            import ctypes
            from ctypes import wintypes
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.GetCurrentProcess.restype = wintypes.HANDLE
            k32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            # IDLE (0x40) em segundo plano; BELOW_NORMAL (0x4000) nos outros casos
            k32.SetPriorityClass(k32.GetCurrentProcess(), 0x40 if background else 0x4000)
        else:
            os.nice(15 if background else 10)
    except Exception:  # noqa: BLE001
        pass


def run_prepare(args) -> int:
    from concurrent.futures import ThreadPoolExecutor
    from .media import READ_LOG, default_cache_dir, recent_read_rate
    from .prepare import prepare_clip
    from .project import Clip, expand_paths
    bind_children_to_process()
    _low_priority(args.background)
    workers = args.workers
    if args.background:
        from .media import load_read_stats, set_background
        try:        # MEGASINC_BG_BYTES: limite de leitura em bytes/s (só para testes)
            limit = float(os.environ.get("MEGASINC_BG_BYTES") or 0) or None
        except ValueError:
            limit = None
        set_background(True, bytes_per_s=limit, speed=args.speed)
        load_read_stats(default_cache_dir() / "leitura-medida.json")
        # um arquivo por vez para não disputar o disco (dois no modo rápido)
        workers = 2 if (args.speed == "fast" and limit is None) else 1
    paths = list(args.inputs or [])
    if args.list:
        with open(args.list, encoding="utf-8-sig") as f:
            paths += [ln.split("\t")[-1].strip() for ln in f if ln.strip()]
    files = expand_paths(paths, explicit=bool(args.list))
    cache = default_cache_dir()
    out = _emit if args.machine else (lambda o: print(o.get("msg", o)))
    done, failed = [0], []
    reported: set[str] = set()           # arquivos cuja leitura já foi informada
    lock = threading.Lock()

    def one(path):
        c = Clip(path=os.path.abspath(path))
        try:
            prepare_clip(c, cache)
        except Exception as e:  # noqa: BLE001
            failed.append({"path": path, "error": str(e)})
        with lock:
            done[0] += 1
            ev = {"type": "progress", "f": round(done[0] / max(1, len(files)), 4),
                  "msg": f"Analisando {done[0]}/{len(files)}", "file": path}
            read = next((r for r in reversed(list(READ_LOG)) if r["path"] == c.path), None)
            if args.background and read and read["bytes"] > 0 and c.path not in reported:
                # leitura real (medida pelo ffmpeg), para o painel mostrar: deste arquivo e
                # o ritmo dos últimos arquivos somando os que rodaram ao mesmo tempo
                reported.add(c.path)
                rate, network = recent_read_rate()
                ev.update(read_bytes=read["bytes"], read_seconds=round(read["end"] - read["start"], 2),
                          read_rate=int(rate), network=bool(network))
                if read.get("paced"):       # a origem não acompanhava: ritmo reduzido sozinho
                    ev["paced"] = True
                if read.get("mode") == "seq":   # servidor lento com saltos: lê o arquivo inteiro
                    ev["sequential"] = True
            out(ev)
    with ThreadPoolExecutor(max(1, workers)) as ex:
        list(ex.map(one, files))
    out({"type": "result", "prepared": len(files) - len(failed), "failed": failed,
         "version": __version__, "msg": f"{len(files) - len(failed)} arquivo(s) prontos"})
    return 0


def run_cache(args) -> int:
    from .media import default_cache_dir
    d = default_cache_dir()
    files = [f for f in d.iterdir() if f.is_file()]
    if args.clear:
        for f in files:
            try:
                f.unlink()
            except OSError:
                pass
        files = [f for f in d.iterdir() if f.is_file()]
    size = sum(f.stat().st_size for f in files)
    res = {"type": "result", "version": __version__, "bytes": size, "files": len(files),
           "dir": str(d),
           "msg": f"Análise salva: {size / 1e6:.1f} MB em {d}"}
    _emit(res) if args.machine else print(res["msg"])
    return 0


def main(argv=None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    if args.cmd == "prepare":
        return run_prepare(args)
    if args.cmd == "cache":
        return run_cache(args)
    if args.cmd == "sync":
        return run_sync(args)
    if args.cmd == "info":
        print(describe_tools())
        return 0
    if args.cmd == "install-panel":
        from .panel_install import (bundled_version, install_panel, installed_version,
                                    uninstall_panel, update_if_outdated)
        if args.uninstall:
            print("Painel removido." if uninstall_panel() else "O painel não estava instalado.")
            return 0
        if args.if_outdated:
            before = installed_version()
            new = update_if_outdated()
            res = {"type": "result", "version": __version__, "updated": bool(new),
                   "panel": new or before, "bundled": bundled_version()}
            _emit(res) if args.machine else print(
                f"Painel atualizado para {new}." if new else "Painel já está em dia.")
            return 0
        dest = install_panel()
        if args.machine:
            _emit({"type": "result", "version": __version__, "updated": True,
                   "panel": bundled_version(), "dest": str(dest)})
            return 0
        print(f"Painel instalado em: {dest}\nReinicie o Premiere Pro e abra "
              "Janela › Extensões › Mega Sinc.")
        return 0
    from .gui.app import run_gui
    return run_gui()


if __name__ == "__main__":
    sys.exit(main())
