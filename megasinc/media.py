"""Localização do FFmpeg, leitura de metadados (probe) e extração de áudio."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from dataclasses import dataclass, replace as dc_replace
from fractions import Fraction
from pathlib import Path
from typing import Callable, Optional

import numpy as np

# Taxa usada internamente para análise (precisão de 1/16000 s = 0,06 ms).
ANALYSIS_SR = 16000

VIDEO_EXTS = {
    ".mov", ".mp4", ".m4v", ".mxf", ".avi", ".mts", ".m2ts", ".mkv", ".3gp",
    ".webm", ".mpg", ".mpeg", ".wmv", ".dv", ".braw", ".r3d", ".insv", ".lrv",
}
AUDIO_EXTS = {
    ".wav", ".bwf", ".aif", ".aiff", ".mp3", ".m4a", ".aac", ".flac", ".ogg",
    ".opus", ".wma", ".caf",
}
MEDIA_EXTS = VIDEO_EXTS | AUDIO_EXTS


class FFmpegError(RuntimeError):
    pass


class Cancelled(Exception):
    pass


_POPEN_KW: dict = {}
if sys.platform == "win32":  # evita abrir janelas de console no Windows
    _POPEN_KW["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# --------------------------------------------------------------------------
# Processos filhos (ffmpeg): nunca podem ficar rodando sozinhos
# --------------------------------------------------------------------------
# Quando o painel do Premiere cancela (ou pausa) uma análise, ele encerra este processo
# à força. Sem os cuidados abaixo o ffmpeg continuava lendo a mídia sozinho — e, no
# Windows, segurava o arquivo de cache que a próxima análise ia gravar.
_children: set = set()
_tmp_files: set = set()     # temporários em gravação (apagados se o processo for encerrado)
_children_lock = threading.Lock()
_job_handle = None          # Windows: mantém o Job Object vivo enquanto o processo existir


def _track_child(proc) -> None:
    with _children_lock:
        _children.add(proc)


def _untrack_child(proc) -> None:
    with _children_lock:
        _children.discard(proc)


def kill_children() -> None:
    """Encerra todos os ffmpeg em andamento (usado ao receber SIGTERM)."""
    with _children_lock:
        procs = list(_children)
    for p in procs:
        try:
            if p.poll() is None:
                p.kill()
        except Exception:  # noqa: BLE001
            pass


def bind_children_to_process() -> bool:
    """Faz os processos filhos morrerem junto com este, mesmo se ele for encerrado à
    força. Windows: Job Object com "kill on close". Mac/Linux: trata o SIGTERM.
    Só para os modos de linha de comando (sync/prepare): na interface gráfica os filhos
    incluem programas abertos pelo usuário, que não podem morrer com o app."""
    global _job_handle
    if sys.platform != "win32":
        try:
            import signal

            def _term(_sig, _frm):
                kill_children()
                for f in list(_tmp_files):
                    try:
                        os.unlink(f)
                    except OSError:
                        pass
                os._exit(143)
            signal.signal(signal.SIGTERM, _term)
            return True
        except Exception:  # noqa: BLE001
            return False
    try:
        import ctypes
        from ctypes import wintypes

        class _Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64),
                        ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD),
                        ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t),
                        ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t),
                        ("PriorityClass", wintypes.DWORD),
                        ("SchedulingClass", wintypes.DWORD)]

        class _IoCounters(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in (
                "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

        class _Extended(ctypes.Structure):
            _fields_ = [("BasicLimitInformation", _Basic), ("IoInfo", _IoCounters),
                        ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t),
                        ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                                ctypes.c_void_p, wintypes.DWORD]
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        job = k32.CreateJobObjectW(None, None)
        if not job:
            return False
        info = _Extended()
        info.BasicLimitInformation.LimitFlags = 0x2000      # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            return False
        if not k32.AssignProcessToJobObject(job, k32.GetCurrentProcess()):
            return False
        _job_handle = job
        return True
    except Exception:  # noqa: BLE001
        return False


def _lower_io_priority(proc) -> None:
    """Windows: prioridade de disco "muito baixa" só para este ffmpeg. (O modo
    PROCESS_MODE_BACKGROUND_BEGIN faria o mesmo, mas limita a memória do processo a
    32 MB e deixa tudo muito lento.)"""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        val = ctypes.c_ulong(0)                              # IoPriorityVeryLow
        ctypes.WinDLL("ntdll").NtSetInformationProcess(
            ctypes.c_void_p(int(proc._handle)), 33, ctypes.byref(val), ctypes.sizeof(val))
    except Exception:  # noqa: BLE001
        pass


def replace_file(tmp: Path, dst: Path, tries: int = 6) -> None:
    """os.replace tolerante. No Windows o destino pode estar aberto por outro processo
    (outra análise do mesmo arquivo) ou o antivírus pode segurar o arquivo novo por um
    instante. Se o destino já existir com conteúdo, vale o que está lá (o resultado é
    sempre o mesmo para o mesmo arquivo de mídia)."""
    tmp, dst = Path(tmp), Path(dst)
    for k in range(tries):
        try:
            os.replace(tmp, dst)
            return
        except OSError:
            try:
                if dst.exists() and dst.stat().st_size > 0:
                    tmp.unlink(missing_ok=True)
                    return
            except OSError:
                pass
            if k == tries - 1:
                raise
            time.sleep(0.15 * (k + 1))


# Modo segundo plano (análise enquanto o usuário edita no Premiere): o ffmpeg roda com
# prioridade mínima, um núcleo só e leitura do disco limitada, para não disputar a
# mídia com o play do Premiere (principalmente em servidor de rede).
BACKGROUND = {"on": False, "bytes_per_s": 80e6, "net_bytes_per_s": 40e6, "unlimited": False,
              "limiter_ok": True, "share": 0.5}
# Velocidade da escuta em segundo plano: (limite em disco local, limite em rede), bytes/s.
# Numa rede gigabit (~110 MB/s) "normal" usa cerca de um terço do link e "light" um décimo;
# "fast" não limita. Em todos os casos a escuta pausa quando a timeline começa a tocar.
SPEEDS = {"light": (30e6, 12e6), "normal": (80e6, 40e6), "fast": (None, None)}
MAX_RATE = 100.0                 # nunca mais que 100x o tempo real no modo com limite
# Ritmo: o limite em MB/s não protege um servidor ou disco lento (um NAS de discos rígidos
# satura com as centenas de saltos por segundo de um arquivo de câmera bem antes de chegar
# a 40 MB/s). Por isso, quando o ffmpeg anda bem abaixo da velocidade pedida, a origem está
# no limite dela: as próximas leituras usam só uma parte do que ela mostrou entregar
# (PACE_SHARE). Vale por PACE_TTL segundos; depois mede de novo.
PACE: dict[str, dict] = {}       # {raiz: {"ceil": bytes/s entregues no aperto, "t": time.time()}}
PACE_TTL = 300.0
PACE_SHARE = {"light": 0.3, "normal": 0.5}
PACE_BOUND = 0.75                # abaixo de 75% da velocidade pedida = origem no limite
# Jeito de ler arquivos em servidor. Em MOV/MP4/MXF o ffmpeg lê só o áudio, mas em pedidos
# pequenos e espalhados (32 kB, pula ~200 kB, 32 kB...: ~1.800 pedidos por minuto de
# gravação). Servidor com HD mecânico, ainda mais com vários arquivos ao mesmo tempo, sofre
# com isso: a leitura cai para poucos MB/s. Ler o arquivo inteiro em sequência, em blocos
# grandes, pode ser várias vezes mais rápido mesmo lendo mais. O Mega Sinc mede os dois
# jeitos em cada servidor e fica com o melhor:
#   "seek": como sempre (o ffmpeg lê direto do servidor, saltando o vídeo);
#   "seq":  copia o arquivo em blocos grandes para o disco local e analisa a cópia.
ROOT_MODES: dict[str, dict] = {}  # {raiz: {"seek": x tempo real, "seek_bps": bytes/s, "seq": x, "t": time}}
MODES_TTL = 14 * 86400
SEQ_SLOW_SEEK = 20e6             # leitura com saltos abaixo disso (somando os arquivos): testa a contínua
SEQ_BLOCK = 4 << 20              # blocos de 4 MB
SEQ_MIN_FREE = 2e9               # espaço livre que sempre sobra no disco local
_seq_slots = threading.BoundedSemaphore(2)   # cópias ao mesmo tempo (a rede satura com 1-2)
# Leitura medida: {assinatura do tipo de arquivo: bytes lidos por segundo de mídia}. O
# próprio ffmpeg informa quanto leu de cada arquivo; a medida vale para os próximos
# arquivos do mesmo tipo (mesma câmera) e fica guardada entre sessões.
READ_STATS: dict[str, dict] = {}     # {"per_s": bytes por segundo de mídia, "frac": parte do arquivo lida}
READ_LOG: deque = deque(maxlen=16)   # últimas leituras: path, bytes, seeks, start, end, network, rate, parallel
_read_stats_file: Optional[Path] = None
_read_lock = threading.Lock()
_active = {"n": 0, "t": 0.0, "area": 0.0}    # leituras do arquivo original em andamento
_busy = {"n": 0, "t": 0.0, "area": 0.0}      # extrações em andamento (lendo ou analisando a cópia)
_active_lock = threading.Lock()


def _reads_tick(delta: int, now: Optional[float] = None, ctr: Optional[dict] = None) -> float:
    """Marca o início (+1) ou o fim (-1) de uma leitura e devolve a "área" acumulada
    (leituras x segundos). A diferença entre o início e o fim de uma leitura, dividida
    pela duração dela, é quantas rodaram ao mesmo tempo, em média."""
    now = time.monotonic() if now is None else now
    c = _active if ctr is None else ctr
    with _active_lock:
        c["area"] += c["n"] * max(0.0, now - c["t"])
        c["t"] = now
        c["n"] = max(0, c["n"] + delta)
        return c["area"]
_IDLE_PRIORITY_CLASS = 0x00000040


def set_background(on: bool = True, bytes_per_s: Optional[float] = None,
                   speed: str = "normal") -> None:
    """Liga o modo segundo plano. `bytes_per_s` (testes) vale no lugar dos limites de
    `speed` para disco local e rede."""
    local, net = SPEEDS.get(speed, SPEEDS["normal"])
    BACKGROUND["on"] = on
    BACKGROUND["share"] = PACE_SHARE.get(speed, PACE_SHARE["normal"])
    BACKGROUND["unlimited"] = bytes_per_s is None and local is None
    BACKGROUND["bytes_per_s"] = bytes_per_s or local or 0.0
    BACKGROUND["net_bytes_per_s"] = bytes_per_s or net or 0.0


_mounts_cache: list[tuple[str, str]] | None = None


def _network_mounts() -> list[tuple[str, str]]:
    """(ponto de montagem, tipo) dos volumes de rede no Mac/Linux."""
    global _mounts_cache
    if _mounts_cache is None:
        found: list[tuple[str, str]] = []
        try:
            if sys.platform.startswith("linux"):
                with open("/proc/mounts", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        parts = ln.split()
                        if len(parts) > 2:
                            found.append((parts[1], parts[2]))
            elif sys.platform == "darwin":
                out = subprocess.run(["mount"], capture_output=True, text=True, timeout=5).stdout
                for ln in out.splitlines():
                    m = re.match(r".+ on (.+) \(([a-z0-9]+)", ln)
                    if m:
                        found.append((m.group(1), m.group(2)))
        except Exception:  # noqa: BLE001
            pass
        net = ("smbfs", "afpfs", "nfs", "nfs4", "cifs", "smb3", "webdav", "fuse.sshfs")
        _mounts_cache = sorted([(mp, t) for mp, t in found if t in net], key=lambda x: -len(x[0]))
    return _mounts_cache


def is_network_path(path: str) -> bool:
    """True se o arquivo está num servidor (UNC, unidade mapeada ou volume de rede)."""
    p = str(path)
    if p.startswith("\\\\") or p.startswith("//"):
        return True
    if sys.platform == "win32":
        try:
            import ctypes
            drive = os.path.splitdrive(os.path.abspath(p))[0]
            if drive:
                return ctypes.windll.kernel32.GetDriveTypeW(drive + "\\") == 4   # DRIVE_REMOTE
        except Exception:  # noqa: BLE001
            return False
        return False
    ap = os.path.abspath(p)
    return any(ap == mp or ap.startswith(mp.rstrip("/") + "/") for mp, _ in _network_mounts())


_SKIPS_VIDEO = ("mov", "mp4", "m4a", "3gp", "3g2", "mj2", "mxf")   # o ffmpeg salta o vídeo sem ler
_IO_BLOCK = 32768        # cada salto faz o ffmpeg ler um bloco deste tamanho


def read_signature(info: "MediaInfo") -> str:
    """Arquivos da mesma câmera/formato têm a mesma estrutura e custam o mesmo para ler."""
    fmt = (info.format_name or Path(info.path).suffix.lower().lstrip(".")).lower()
    return "|".join([fmt, info.video_codec or "-", info.audio_codec or "-",
                     f"{info.audio_streams}x{info.audio_channels}", f"{info.width}x{info.height}",
                     f"{float(info.fps):.2f}" if info.fps else "-", info.make, info.model])


def load_read_stats(path: Path) -> None:
    """Carrega (e passa a guardar em `path`) as leituras medidas em sessões anteriores."""
    global _read_stats_file
    _read_stats_file = Path(path)
    try:
        data = json.loads(_read_stats_file.read_text(encoding="utf-8"))
        types, paces = data.get("types") or {}, data.get("pace") or {}
        modes = data.get("modes") or {}
    except (OSError, ValueError, TypeError, AttributeError):
        return
    for root, v in modes.items():
        try:
            if 0 <= time.time() - float(v["t"]) <= MODES_TTL:
                ROOT_MODES[str(root)] = {k: float(x) for k, x in v.items()
                                         if k in ("seek", "seek_bps", "seq", "t")}
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
    for key, v in types.items():
        try:
            per_s, frac = float(v["per_s"]), float(v.get("frac", 0.0))
            if per_s > 0:
                READ_STATS[str(key)] = {"per_s": per_s, "frac": min(max(frac, 0.0), 1.0)}
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
    for root, v in paces.items():
        try:
            ceil, t = float(v["ceil"]), float(v["t"])
            if ceil > 0 and 0 <= time.time() - t <= PACE_TTL:
                PACE[str(root)] = {"ceil": ceil, "t": t}
        except (ValueError, TypeError, KeyError, AttributeError):
            continue


def _save_read_stats() -> None:
    """Guarda as medidas (chamar com _read_lock)."""
    if _read_stats_file is None:
        return
    try:
        tmp = _read_stats_file.with_name(
            f"{_read_stats_file.name}.{os.getpid()}-{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps({"types": READ_STATS, "pace": PACE, "modes": ROOT_MODES}),
                       encoding="utf-8")
        replace_file(tmp, _read_stats_file)
    except OSError:
        pass


def storage_root(path: str) -> str:
    """Unidade, compartilhamento de rede ou volume onde o arquivo está."""
    p = str(path).replace("\\", "/")
    if p.startswith("//"):
        return "//" + "/".join([x for x in p.split("/") if x][:2]).lower()
    if len(p) > 1 and p[1] == ":":
        return p[:2].upper()
    ap = os.path.abspath(path)
    best = ""
    for mp, _ in _network_mounts():
        if (ap == mp or ap.startswith(mp.rstrip("/") + "/")) and len(mp) > len(best):
            best = mp
    if not best and ap.startswith("/Volumes/"):
        best = "/".join(ap.split("/")[:3])
    return best or "local"


def background_limit(info: "MediaInfo") -> tuple[float, bool]:
    """(limite de leitura deste arquivo em bytes/s, ritmo reduzido?)."""
    limit = BACKGROUND["net_bytes_per_s"] if is_network_path(info.path) else BACKGROUND["bytes_per_s"]
    pace = PACE.get(storage_root(info.path))
    if pace and 0 <= time.time() - pace["t"] <= PACE_TTL:
        paced = pace["ceil"] * BACKGROUND["share"]
        if paced < limit:
            return paced, True
    return limit, False


def _skips_video(info: "MediaInfo") -> bool:
    fmt = (info.format_name or "").lower().split(",")
    return info.has_video and any(k in fmt for k in _SKIPS_VIDEO)


def read_mode(info: "MediaInfo") -> str:
    """"seek" (ler direto do servidor, saltando o vídeo) ou "seq" (copiar inteiro em
    sequência e analisar a cópia), pelo que já foi medido neste servidor."""
    forced = os.environ.get("MEGASINC_READ_MODE", "").strip().lower()
    if forced in ("seek", "seq"):
        return forced
    if not is_network_path(info.path) or not _skips_video(info):
        return "seek"           # disco local, ou formato que já é lido inteiro (MTS)
    m = ROOT_MODES.get(storage_root(info.path)) or {}
    if not m or not 0 <= time.time() - m.get("t", 0) <= MODES_TTL:
        return "seek"
    if "seq" in m and "seek" in m:
        return "seq" if m["seq"] > m["seek"] else "seek"
    if "seek" in m and m.get("seek_bps", 1e18) < SEQ_SLOW_SEEK:
        return "seq"            # leitura com saltos lenta: experimenta a contínua
    return "seek"


def note_mode(info: "MediaInfo", mode: str, speed: float, bps: float) -> None:
    """Guarda a velocidade (x tempo real, somando os arquivos em paralelo) de um jeito de
    ler neste servidor. Só vale para leitura sem limite (sincronizar ou escuta rápida)."""
    if speed <= 0 or info.duration < 2.0 or not is_network_path(info.path) or not _skips_video(info):
        return
    root = storage_root(info.path)
    with _read_lock:
        m = dict(ROOT_MODES.get(root) or {})
        old = m.get(mode)
        m[mode] = speed if not old else 0.6 * old + 0.4 * speed
        if mode == "seek":
            m["seek_bps"] = bps if "seek_bps" not in m else 0.6 * m["seek_bps"] + 0.4 * bps
        m["t"] = time.time()
        ROOT_MODES[root] = m
        _save_read_stats()


def note_pace(info: "MediaInfo", requested: float, achieved: float, per_s: float,
              min_seconds: float = 0.4) -> bool:
    """Depois de (ou durante) uma extração com limite: `requested` e `achieved` são
    velocidades em x tempo real, `per_s` os bytes lidos por segundo de mídia. Se o ffmpeg
    andou bem abaixo do pedido, a origem (servidor, disco, ou o computador ocupado) estava
    no limite: guarda quanto ela entregou. Devolve True quando o ritmo foi reduzido."""
    if requested <= 1.5 or achieved <= 0 or per_s <= 0 or info.duration <= 0:
        return False
    if info.duration / achieved < min_seconds or achieved >= PACE_BOUND * requested:
        return False
    with _read_lock:
        PACE[storage_root(info.path)] = {"ceil": achieved * per_s, "t": time.time()}
        _save_read_stats()
    return True


def note_read(info: "MediaInfo", bytes_read: int, seeks: int, start: float, end: float,
              rate: float = 0.0, parallel: float = 1.0, paced: bool = False,
              learn: bool = True, mode: str = "seek") -> None:
    """Registra a leitura medida de um arquivo (base do limite dos próximos). `start` e
    `end` são instantes de time.monotonic(); `parallel`, quantas extrações rodaram ao
    mesmo tempo, em média, enquanto esta rodava; `paced`, se o ritmo estava reduzido."""
    READ_LOG.append({"path": info.path, "bytes": int(bytes_read), "seeks": int(seeks),
                     "start": float(start), "end": float(end), "parallel": max(1.0, float(parallel)),
                     "network": is_network_path(info.path), "rate": float(rate), "paced": bool(paced),
                     "mode": mode})
    if not learn or bytes_read <= 0 or info.duration < 2.0:
        return
    per_s = bytes_read / info.duration
    try:
        frac = min(1.0, bytes_read / os.path.getsize(info.path))
    except (OSError, ZeroDivisionError):
        frac = 0.0
    key = read_signature(info)
    with _read_lock:
        old = READ_STATS.get(key)
        if old:                                  # sobe rápido, desce devagar
            per_s = max(per_s, 0.7 * old["per_s"] + 0.3 * per_s)
            frac = max(frac, 0.7 * old["frac"] + 0.3 * frac)
        READ_STATS[key] = {"per_s": per_s, "frac": frac}
        _save_read_stats()


def recent_read_rate(last: int = 4) -> tuple[float, bool]:
    """(bytes por segundo, veio da rede?) das últimas leituras: o total lido dividido pelo
    tempo em que havia pelo menos uma leitura acontecendo (leituras ao mesmo tempo somam)."""
    reads = sorted((r for r in list(READ_LOG)[-last:] if r["bytes"] > 0 and r["end"] > r["start"]),
                   key=lambda r: r["start"])
    if not reads:
        return 0.0, False
    busy, upto = 0.0, None
    for r in reads:
        since = r["start"] if upto is None else max(r["start"], upto)
        busy += max(0.0, r["end"] - since)
        upto = r["end"] if upto is None else max(upto, r["end"])
    if busy <= 0:
        return 0.0, False
    return sum(r["bytes"] for r in reads) / busy, any(r["network"] for r in reads)


def clear_read_log() -> None:
    """Esquece as leituras anteriores (início de uma nova análise)."""
    READ_LOG.clear()


def reading_text(last: int = 4) -> str:
    """Texto da leitura real para as mensagens de progresso ("lendo 35,2 MB/s da rede")."""
    rate, network = recent_read_rate(last)
    if rate <= 0:
        return ""
    reads = list(READ_LOG)[-last:]
    seq = bool(reads) and reads[-1].get("mode") == "seq"
    return (f"lendo {rate / 1e6:.1f} MB/s".replace(".", ",") + (" da rede" if network else "")
            + (" (arquivo inteiro, em sequência)" if seq else ""))


def read_bytes_per_s(info: "MediaInfo") -> float:
    """Bytes de arquivo lidos por segundo de mídia ao extrair só o áudio.

    Se já foi medido para este tipo de arquivo, usa a medida. Senão, parte de um palpite
    para o pior caso: em MOV/MP4/MXF o ffmpeg salta o vídeo e lê só o áudio, mas cada
    salto custa um bloco de 32 kB — e há câmeras que gravam um pedaço de áudio por
    quadro. Nos outros formatos (MTS, AVI, MKV...) o arquivo é lido inteiro."""
    try:
        size = os.path.getsize(info.path)
    except OSError:
        size = 0
    total = size / info.duration if (size > 0 and info.duration > 0) else 0.0
    measured = READ_STATS.get(read_signature(info))
    if measured:
        if total > 0 and measured["frac"] >= 0.85:       # tipo lido por inteiro: vale o tamanho deste arquivo
            return total * 1.05
        est = measured["per_s"] * 1.1
        return min(est, total * 1.05) if total > 0 else est
    fmt = (info.format_name or "").lower()
    if info.has_video and any(k in fmt.split(",") for k in _SKIPS_VIDEO):
        audio = info.audio_bitrate / 8.0
        if audio <= 0:                                   # sem bitrate: supõe PCM 24 bits
            audio = 48000 * 3 * max(1, info.audio_channels) * max(1, info.audio_streams)
        fps = float(info.fps) if info.fps else 30.0
        guess = audio + _IO_BLOCK * min(fps, 60.0)
        return min(total, guess) if total > 0 else guess
    return total


def background_rate(info: "MediaInfo") -> float:
    """Velocidade de leitura (x tempo real) que respeita o limite de bytes por segundo."""
    per_s = read_bytes_per_s(info)
    if per_s <= 0:
        return 1.0
    return min(max(1.0, background_limit(info)[0] / per_s), MAX_RATE)


def _background_args(info: "MediaInfo") -> list[str]:
    """Opções de entrada do ffmpeg no modo segundo plano (antes do -i)."""
    return ["-threads", "1"] if BACKGROUND["on"] else []


def _limiter(info: "MediaInfo") -> tuple[Optional[str], float]:
    """(filtro que limita a velocidade no modo segundo plano, velocidade em x tempo real).

    O limite é um filtro de áudio (arealtime), não a opção -readrate do ffmpeg: nas versões
    novas do ffmpeg (as que vão dentro do instalador) o -readrate acima de poucas vezes o
    tempo real desaba — medido: pedindo 30x, um MOV de câmera era lido a 0,05x. O filtro
    segura a saída e, com ela, a leitura do arquivo, igual em todas as versões."""
    if not BACKGROUND["on"] or BACKGROUND["unlimited"] or not BACKGROUND["limiter_ok"]:
        return None, 0.0
    rate = background_rate(info)
    # limit: atrasos de até ~1 s (relógio grosso do sistema, disco ocupado) são recuperados;
    # acima disso o filtro recomeça a contagem em vez de disparar para compensar
    return f"arealtime=speed={rate:.2f}:limit={max(2.0, rate):.2f}", rate


def _background_popen() -> tuple[list[str], dict]:
    """Prefixo do comando e opções do Popen no modo segundo plano."""
    kw = dict(_POPEN_KW)
    prefix: list[str] = []
    if BACKGROUND["on"]:
        if sys.platform == "win32":
            kw["creationflags"] = kw.get("creationflags", 0) | _IDLE_PRIORITY_CLASS
        elif sys.platform == "darwin" and os.path.exists("/usr/sbin/taskpolicy"):
            prefix = ["/usr/sbin/taskpolicy", "-b"]      # CPU e disco em segundo plano
        elif shutil.which("nice"):
            prefix = ["nice", "-n", "10"]
    return prefix, kw


def is_media_file(path: str | os.PathLike) -> bool:
    p = Path(path)
    return p.suffix.lower() in MEDIA_EXTS and not p.name.startswith("._")


def is_audio_ext(path: str | os.PathLike) -> bool:
    return Path(path).suffix.lower() in AUDIO_EXTS


# --------------------------------------------------------------------------
# Localização dos executáveis
# --------------------------------------------------------------------------

def _exe(name: str) -> str:
    return name + (".exe" if sys.platform == "win32" else "")


def _bundle_dirs() -> list[Path]:
    dirs: list[Path] = []
    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            dirs += [Path(meipass) / "ffmpeg", Path(meipass)]
        exe_dir = Path(sys.executable).resolve().parent
        dirs += [
            exe_dir / "ffmpeg",
            exe_dir,
            exe_dir.parent / "Resources" / "ffmpeg",   # macOS .app
            exe_dir.parent / "Frameworks" / "ffmpeg",
        ]
    dirs.append(Path(__file__).resolve().parent.parent / "vendor" / "ffmpeg")
    return dirs


_EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/opt/local/bin"]
_tool_cache: dict[str, Optional[str]] = {}


def find_tool(name: str) -> Optional[str]:
    """Procura ffmpeg/ffprobe: variável de ambiente, pacote do app, PATH, imageio-ffmpeg."""
    if name in _tool_cache:
        return _tool_cache[name]
    result: Optional[str] = None
    env = os.environ.get(f"MEGASINC_{name.upper()}")
    candidates = [Path(env)] if env else []
    candidates += [d / _exe(name) for d in _bundle_dirs()]
    for c in candidates:
        if c.is_file():
            result = str(c)
            break
    if result is None and name == "ffprobe":
        ff = find_tool("ffmpeg")
        if ff:
            sib = Path(ff).parent / _exe("ffprobe")
            if sib.is_file():
                result = str(sib)
    if result is None:
        result = shutil.which(name) or shutil.which(
            name, path=os.pathsep.join(_EXTRA_PATH))
    if result is None and name == "ffmpeg":
        try:
            import imageio_ffmpeg  # type: ignore
            p = imageio_ffmpeg.get_ffmpeg_exe()
            if p and os.path.isfile(p):
                result = p
        except Exception:
            pass
    _tool_cache[name] = result
    return result


def require_ffmpeg() -> str:
    ff = find_tool("ffmpeg")
    if not ff:
        raise FFmpegError(
            "FFmpeg não encontrado. Instale o FFmpeg (ex.: 'brew install ffmpeg' no Mac "
            "ou 'winget install ffmpeg' no Windows) ou defina MEGASINC_FFMPEG.")
    return ff


def _run(cmd: list[str], timeout: float = 120) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=timeout, **_POPEN_KW)


# --------------------------------------------------------------------------
# Taxas de quadro e timecode
# --------------------------------------------------------------------------

STANDARD_RATES = [
    Fraction(24000, 1001), Fraction(24), Fraction(25), Fraction(30000, 1001),
    Fraction(30), Fraction(48), Fraction(50), Fraction(60000, 1001), Fraction(60),
    Fraction(100), Fraction(120000, 1001), Fraction(120), Fraction(15), Fraction(12),
]


def snap_fps(value) -> Optional[Fraction]:
    try:
        f = Fraction(value) if not isinstance(value, str) else Fraction(value.strip())
    except (ValueError, ZeroDivisionError):
        return None
    if f <= 0 or f > 1000:
        return None
    for std in STANDARD_RATES:
        if abs(float(f) / float(std) - 1) < 0.002:
            return std
    return f.limit_denominator(1001)


def parse_fps_string(s: str) -> Optional[Fraction]:
    """'29.97' / '30000/1001' / '25' -> Fraction."""
    s = s.strip().replace(",", ".")
    if not s or s.lower() == "auto":
        return None
    try:
        if "/" in s:
            n, d = s.split("/", 1)
            return snap_fps(Fraction(int(n), int(d)))
        return snap_fps(Fraction(s))
    except (ValueError, ZeroDivisionError):
        return None


def fps_label(f: Optional[Fraction]) -> str:
    if f is None:
        return "—"
    v = float(f)
    return f"{v:.3f}".rstrip("0").rstrip(".")


def nominal_fps(fps: Fraction) -> int:
    return int(round(float(fps)))


def tc_to_frames(tc: str, fps: Fraction) -> int:
    parts = [int(p) for p in re.split(r"[:;.,]", tc.strip()) if p != ""]
    if len(parts) != 4:
        raise ValueError(f"timecode inválido: {tc}")
    h, m, s, f = parts
    nom = nominal_fps(fps)
    drop = (";" in tc or "," in tc) and fps.denominator == 1001
    if drop and nom in (30, 60):
        dropf = 2 * (nom // 30)
        total_min = 60 * h + m
        return (3600 * h + 60 * m + s) * nom + f - dropf * (total_min - total_min // 10)
    return ((h * 60 + m) * 60 + s) * nom + f


def frames_to_tc(frames: int, fps: Fraction, drop: bool = False) -> str:
    nom = nominal_fps(fps)
    frames = max(0, int(frames))
    if drop and fps.denominator == 1001 and nom in (30, 60):
        dropf = 2 * (nom // 30)
        per_10 = nom * 600 - dropf * 9
        per_min = nom * 60 - dropf
        d, mm = divmod(frames, per_10)
        if mm > dropf:
            frames += dropf * 9 * d + dropf * ((mm - dropf) // per_min)
        else:
            frames += dropf * 9 * d
        sep = ";"
    else:
        sep = ":"
    f = frames % nom
    s = (frames // nom) % 60
    m = (frames // (nom * 60)) % 60
    h = frames // (nom * 3600)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{f:02d}"


def seconds_to_tc(seconds: float, fps: Fraction) -> str:
    return frames_to_tc(int(round(seconds * float(fps))), fps)


# --------------------------------------------------------------------------
# Metadados
# --------------------------------------------------------------------------

@dataclass
class MediaInfo:
    path: str
    duration: float = 0.0
    has_video: bool = False
    has_audio: bool = False
    width: int = 0
    height: int = 0
    fps: Optional[Fraction] = None
    audio_rate: int = 48000
    audio_channels: int = 0
    audio_streams: int = 0
    audio_bits: int = 16
    timecode: Optional[str] = None
    time_reference: Optional[int] = None  # BWF: amostras desde a meia-noite
    video_codec: str = ""
    audio_codec: str = ""
    make: str = ""
    model: str = ""
    # início do áudio em relação ao início do vídeo dentro do arquivo (s)
    audio_delay: float = 0.0
    # horário de início da gravação (epoch, s) e de onde veio: "meta" ou "file"
    created: Optional[float] = None
    created_src: str = ""
    format_name: str = ""          # contêiner segundo o ffprobe (ex.: "mov,mp4,m4a,3gp,3g2,mj2")
    audio_bitrate: float = 0.0     # bits/s somados de todas as trilhas de áudio

    def start_seconds(self) -> Fraction:
        """Início da mídia segundo o timecode/BWF embutido (0 se não houver)."""
        if self.has_video and self.timecode and self.fps:
            try:
                return Fraction(tc_to_frames(self.timecode, self.fps)) / self.fps
            except ValueError:
                return Fraction(0)
        if not self.has_video and self.time_reference and self.audio_rate:
            return Fraction(int(self.time_reference), int(self.audio_rate))
        return Fraction(0)

    def to_dict(self) -> dict:
        d = self.__dict__.copy()
        d["fps"] = str(self.fps) if self.fps else None
        return d

    @classmethod
    def from_dict(cls, d: dict) -> "MediaInfo":
        d = dict(d)
        d["fps"] = Fraction(d["fps"]) if d.get("fps") else None
        known = cls.__dataclass_fields__.keys()
        return cls(**{k: v for k, v in d.items() if k in known})


def _channels_from_layout(text: str) -> int:
    t = text.lower()
    m = re.search(r"(\d+)\s*channels", t)
    if m:
        return int(m.group(1))
    table = {"mono": 1, "stereo": 2, "2.1": 3, "quad": 4, "4.0": 4, "5.0": 5,
             "5.1": 6, "6.1": 7, "7.1": 8, "hexagonal": 6, "octagonal": 8}
    for k, v in table.items():
        if re.search(rf"\b{re.escape(k)}\b", t):
            return v
    return 2


def probe(path: str) -> MediaInfo:
    path = str(path)
    if not os.path.isfile(path):
        raise FFmpegError(f"Arquivo não encontrado: {path}")
    ffprobe = find_tool("ffprobe")
    if ffprobe:
        try:
            return _probe_ffprobe(ffprobe, path)
        except (FFmpegError, subprocess.TimeoutExpired, json.JSONDecodeError):
            pass
    return _probe_ffmpeg(require_ffmpeg(), path)


def _bits_from_fmt(fmt: str, codec: str) -> int:
    m = re.search(r"(\d+)", codec or "")
    if codec.startswith("pcm_") and m:
        return int(m.group(1))
    if "flt" in (fmt or "") or "s32" in (fmt or ""):
        return 32
    if "s24" in (fmt or ""):
        return 24
    return 16


def parse_datetime(text: str) -> Optional[float]:
    """'2026-11-20T15:32:10.000000Z' / '2026-11-20 15:32:10' / com fuso -> epoch."""
    from datetime import datetime, timezone
    t = (text or "").strip()
    if not t:
        return None
    t = t.replace("Z", "+00:00")
    t = re.sub(r"([+-]\d\d)(\d\d)$", r"\1:\2", t)          # -0300 -> -03:00
    try:
        dt = datetime.fromisoformat(t.replace(" ", "T", 1))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    if dt.year < 1990:                                        # relógio da câmera não ajustado
        return None
    return dt.timestamp()


def _fill_created(info: "MediaInfo", meta_text: Optional[str]) -> None:
    """Horário de início: metadado da câmera; senão, data de modificação do arquivo
    menos a duração (a câmera grava o arquivo ao terminar)."""
    t = parse_datetime(meta_text) if meta_text else None
    if t is not None:
        info.created, info.created_src = t, "meta"
        return
    try:
        info.created = os.path.getmtime(info.path) - info.duration
        info.created_src = "file"
    except OSError:
        pass


def _float(v) -> Optional[float]:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _probe_ffprobe(ffprobe: str, path: str) -> MediaInfo:
    r = _run([ffprobe, "-v", "error", "-print_format", "json", "-show_format",
              "-show_streams", path], timeout=60)
    if r.returncode != 0:
        raise FFmpegError(r.stderr.decode("utf-8", "replace").strip() or "ffprobe falhou")
    data = json.loads(r.stdout.decode("utf-8", "replace") or "{}")
    fmt = data.get("format", {}) or {}
    ftags = {k.lower(): v for k, v in (fmt.get("tags") or {}).items()}
    info = MediaInfo(path=path)
    durations = []
    v_start = a_start = None
    for st in data.get("streams", []):
        ctype = st.get("codec_type")
        tags = {k.lower(): v for k, v in (st.get("tags") or {}).items()}
        disp = st.get("disposition") or {}
        if "timecode" in tags and not info.timecode:
            info.timecode = tags["timecode"]
        if ctype == "video" and not disp.get("attached_pic") and not info.has_video:
            info.has_video = True
            info.width = int(st.get("width") or 0)
            info.height = int(st.get("height") or 0)
            info.video_codec = st.get("codec_name", "")
            fr = None
            for key in ("avg_frame_rate", "r_frame_rate"):
                v = st.get(key)
                if v and v not in ("0/0", "0/1"):
                    fr = snap_fps(v)
                    if fr:
                        break
            info.fps = fr
            v_start = _float(st.get("start_time"))
            if st.get("duration"):
                durations.append(float(st["duration"]))
        elif ctype == "audio" and int(st.get("channels") or 0) > 0:
            info.audio_streams += 1
            if not info.has_audio:
                info.has_audio = True
                info.audio_rate = int(st.get("sample_rate") or 48000)
                info.audio_channels = int(st.get("channels") or 2)
                info.audio_codec = st.get("codec_name", "")
                info.audio_bits = int(st.get("bits_per_raw_sample") or 0) or \
                    _bits_from_fmt(st.get("sample_fmt", ""), info.audio_codec)
                a_start = _float(st.get("start_time"))
            br = _float(st.get("bit_rate")) or 0.0
            if br <= 0 and str(st.get("codec_name", "")).startswith("pcm_"):
                bits = int(st.get("bits_per_sample") or 0) or 24
                br = float(int(st.get("sample_rate") or 48000) * int(st.get("channels") or 2) * bits)
            info.audio_bitrate += br
            if st.get("duration"):
                durations.append(float(st["duration"]))
    info.format_name = str(fmt.get("format_name") or "")
    if fmt.get("duration"):
        info.duration = float(fmt["duration"])
    elif durations:
        info.duration = max(durations)
    if v_start is not None and a_start is not None and abs(a_start - v_start) < 5.0:
        info.audio_delay = a_start - v_start
    info.timecode = info.timecode or ftags.get("timecode")
    tr = ftags.get("time_reference")
    if tr and str(tr).isdigit():
        info.time_reference = int(tr)
    _fill_created(info, ftags.get("com.apple.quicktime.creationdate")
                  or ftags.get("creation_time") or ftags.get("date"))
    info.make = ftags.get("com.apple.quicktime.make") or ftags.get("make") or ""
    info.model = ftags.get("com.apple.quicktime.model") or ftags.get("model") or ""
    if not info.has_video and not info.has_audio:
        raise FFmpegError("Nenhuma trilha de áudio ou vídeo encontrada")
    return info


_DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_STREAM_RE = re.compile(
    r"Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*(Video|Audio|Data|Subtitle):\s*(.*)")


def _probe_ffmpeg(ffmpeg: str, path: str) -> MediaInfo:
    """Fallback quando não há ffprobe: interpreta a saída de 'ffmpeg -i'."""
    r = _run([ffmpeg, "-hide_banner", "-nostdin", "-i", path], timeout=60)
    text = r.stderr.decode("utf-8", "replace")
    if "Invalid data" in text or "No such file" in text:
        raise FFmpegError(text.strip().splitlines()[-1] if text.strip() else "ffmpeg falhou")
    info = MediaInfo(path=path)
    m = _DUR_RE.search(text)
    if m:
        info.duration = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    for kind, desc in _STREAM_RE.findall(text):
        if kind == "Video" and "attached pic" not in desc and not info.has_video:
            info.has_video = True
            info.video_codec = desc.split()[0].strip(",")
            sm = re.search(r"\b(\d{2,5})x(\d{2,5})\b", desc)
            if sm:
                info.width, info.height = int(sm.group(1)), int(sm.group(2))
            fm = re.search(r"([\d.]+)\s*fps", desc) or re.search(r"([\d.]+)\s*tbr", desc)
            if fm:
                info.fps = snap_fps(Fraction(fm.group(1)))
        elif kind == "Audio":
            info.audio_streams += 1
            if not info.has_audio:
                info.has_audio = True
                info.audio_codec = desc.split()[0].strip(",")
                hm = re.search(r"(\d+)\s*Hz", desc)
                if hm:
                    info.audio_rate = int(hm.group(1))
                after_hz = desc.split("Hz", 1)[-1]
                info.audio_channels = _channels_from_layout(after_hz.split(",")[1] if "," in after_hz else after_hz)
                bm = re.search(r"\b(s16|s24|s32|flt|fltp|s16p|s32p|dbl)\b", desc)
                info.audio_bits = _bits_from_fmt(bm.group(1) if bm else "", info.audio_codec)
    tm = re.search(r"timecode\s*:\s*(\d\d[:;]\d\d[:;]\d\d[:;.,]\d\d)", text)
    if tm:
        info.timecode = tm.group(1)
    cm = re.search(r"(?:creationdate|creation_time)\s*:\s*(\S+)", text)
    _fill_created(info, cm.group(1) if cm else None)
    trm = re.search(r"time_reference\s*:\s*(\d+)", text)
    if trm:
        info.time_reference = int(trm.group(1))
    if not info.has_video and not info.has_audio:
        raise FFmpegError("Nenhuma trilha de áudio ou vídeo encontrada")
    return info


# --------------------------------------------------------------------------
# Extração de áudio para análise (com cache em disco)
# --------------------------------------------------------------------------

def default_cache_dir() -> Path:
    d = Path(tempfile.gettempdir()) / "mega_sinc_cache"
    d.mkdir(parents=True, exist_ok=True)
    return d


CACHE_MAX_BYTES = 12e9          # ~100 h de áudio analisado


def cleanup_cache(cache_dir: Path, max_age_days: float = 7,
                  max_bytes: float = CACHE_MAX_BYTES) -> None:
    """Apaga análises antigas, restos de análises interrompidas (.part/.tmp com mais de
    6 h) e, se o total passar de `max_bytes`, as menos usadas primeiro."""
    now = time.time()
    limit = now - max_age_days * 86400
    keep: list[tuple[float, int, Path]] = []
    try:
        for f in cache_dir.iterdir():
            try:
                st = f.stat()
                stale_tmp = f.suffix in (".part", ".tmp") and st.st_mtime < now - (
                    600 if f.name.endswith(".orig.part") else 6 * 3600)   # cópia do modo contínuo: 10 min
                if st.st_mtime < limit or stale_tmp:
                    f.unlink()
                elif f.is_file():
                    keep.append((st.st_mtime, st.st_size, f))
            except OSError:
                pass
    except OSError:
        return
    total = sum(sz for _, sz, _ in keep)
    if total > max_bytes:
        for _mt, sz, f in sorted(keep, key=lambda k: k[0]):       # mais antigos primeiro
            if total <= max_bytes * 0.8:
                break
            try:
                f.unlink()
                total -= sz
            except OSError:
                pass


def cache_key(path: str, sr: int = ANALYSIS_SR) -> str:
    st = os.stat(path)
    raw = f"{os.path.abspath(path)}|{st.st_size}|{st.st_mtime_ns}|{sr}|v1"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def channel_count(info: MediaInfo) -> int:
    """Canais selecionáveis: trilhas de áudio (se houver várias) ou canais da 1ª trilha."""
    return info.audio_streams if info.audio_streams > 1 else max(1, info.audio_channels)


def _audio_input_args(info: MediaInfo, channel: Optional[int] = None,
                      limiter: Optional[str] = None) -> list[str]:
    """Argumentos de mapeamento de áudio. channel=None mistura tudo; channel=k (1..N)
    usa só a trilha k (arquivos com várias trilhas) ou o canal k da 1ª trilha.
    `limiter` é um filtro a mais no fim da cadeia (limite de velocidade do segundo plano)."""
    tail = f",{limiter}" if limiter else ""
    alone = ["-af", limiter] if limiter else []
    if channel:
        if info.audio_streams > 1:
            k = min(channel, info.audio_streams) - 1
            return ["-map", f"0:a:{k}", "-ac", "1", *alone]
        k = min(channel, max(1, info.audio_channels)) - 1
        return ["-map", "0:a:0", "-af", f"pan=mono|c0=c{k}{tail}"]
    if info.audio_streams > 1:
        ins = "".join(f"[0:a:{i}]" for i in range(info.audio_streams))
        return ["-filter_complex",
                f"{ins}amix=inputs={info.audio_streams}:duration=longest{tail}[aout]",
                "-map", "[aout]", "-ac", "1"]
    return ["-map", "0:a:0", "-ac", "1", *alone]


_AVIO_STATS = re.compile(r"Statistics: (\d+) bytes read, (\d+) seeks")
_ERR_LINE = re.compile(r"rror|nvalid|No such|denied|not found|Unable|Could not|failed", re.I)
_NO_FILTER = re.compile(r"Filter not found|Option not found|No such filter", re.I)


REPACE_AFTER = 5.0       # s de extração antes de julgar, no meio do arquivo, se a origem acompanha


def _copy_sequential(src: str, dst: Path, cancel: Optional[threading.Event],
                     progress: Optional[Callable[[float], None]], limit: float, size: int) -> int:
    """Copia em blocos grandes, em sequência (respeitando `limit` bytes/s se > 0)."""
    n = 0
    t0 = time.monotonic()
    with open(src, "rb") as f, open(dst, "wb") as o:
        while True:
            if cancel is not None and cancel.is_set():
                raise Cancelled()
            b = f.read(SEQ_BLOCK)
            if not b:
                break
            o.write(b)
            n += len(b)
            if progress and size > 0:
                progress(min(1.0, n / size))
            while limit > 0:
                ahead = n / limit - (time.monotonic() - t0)
                if ahead <= 0:
                    break
                if cancel is not None and cancel.is_set():
                    raise Cancelled()
                time.sleep(min(ahead, 0.25))
    return n


def _extract_sequential(info: MediaInfo, out_path: Path, sr: int,
                        cancel: Optional[threading.Event],
                        progress: Optional[Callable[[float], None]],
                        channel: Optional[int]) -> Optional[int]:
    """Modo "seq": copia o arquivo inteiro do servidor (blocos de 4 MB, em sequência) para
    o disco local, analisa a cópia e apaga. None = não deu para usar (falta espaço)."""
    try:
        size = os.path.getsize(info.path)
        free = shutil.disk_usage(out_path.parent).free
    except OSError:
        return None
    if free < size * 1.1 + SEQ_MIN_FREE:
        return None
    local = out_path.with_name(f"{out_path.stem}.{os.getpid()}-{threading.get_ident()}.orig.part")
    limited = BACKGROUND["on"] and not BACKGROUND["unlimited"]
    limit, paced = background_limit(info) if limited else (0.0, False)
    _tmp_files.add(str(local))
    copied = 0
    t0 = t_copy = t_end = 0.0
    area0 = area_c = area_end = busy0 = 0.0
    active = False
    try:
        with _seq_slots:            # só conta como "lendo" depois de sair da fila
            t0 = time.monotonic()
            area0 = _reads_tick(+1, t0)
            busy0 = _reads_tick(+1, t0, _busy)
            active = True
            try:
                copied = _copy_sequential(info.path, local, cancel,
                                          (lambda f: progress(0.85 * f)) if progress else None, limit, size)
            finally:
                t_copy = time.monotonic()
                area_c = _reads_tick(-1, t_copy)        # a partir daqui não lê mais da rede
        n = extract_pcm(dc_replace(info, path=str(local)), out_path, sr, cancel,
                        (lambda f: progress(0.85 + 0.15 * f)) if progress else None, channel,
                        _local=True)
    finally:
        if active:
            t_end = time.monotonic()
            area_end = _reads_tick(-1, t_end, _busy)
        _tmp_files.discard(str(local))
        try:
            local.unlink(missing_ok=True)
        except OSError:
            pass
    copy_s = max(t_copy - t0, 1e-6)
    wall = max(t_end - t0, 1e-6)
    note_read(info, copied, 0, t0, t_copy, 0.0, parallel=max(1.0, (area_c - area0) / copy_s),
              paced=paced, learn=False, mode="seq")
    if limited:
        # o servidor não acompanhou nem a cópia limitada: reduz o ritmo (como no outro modo)
        got = copied / copy_s if copy_s > 0.4 else 0.0
        if limit > 0 and 0 < got < PACE_BOUND * limit:
            with _read_lock:
                PACE[storage_root(info.path)] = {"ceil": got, "t": time.time()}
                _save_read_stats()
    else:
        par = max(1.0, (area_end - busy0) / wall)
        note_mode(info, "seq", info.duration / wall * par, copied / wall * par)
    return n


SEEK_PROBE_S = 3.0      # s de leitura com saltos antes de julgar se o servidor aguenta


def extract_pcm(info: MediaInfo, out_path: Path, sr: int = ANALYSIS_SR,
                cancel: Optional[threading.Event] = None,
                progress: Optional[Callable[[float], None]] = None,
                channel: Optional[int] = None, _repaced: bool = False,
                _local: bool = False, _probed: bool = False) -> int:
    """Decodifica o áudio para PCM 16-bit mono em `out_path`. Retorna nº de amostras.
    `_local`: cópia local feita pelo modo contínuo (sem limite e sem medir de novo)."""
    if not _local and read_mode(info) == "seq":
        n = _extract_sequential(info, out_path, sr, cancel, progress, channel)
        if n is not None:
            return n
    ffmpeg = require_ffmpeg()
    # temporário próprio deste processo/thread: duas análises do mesmo arquivo (painel em
    # segundo plano + sincronização, ou painel + app) nunca escrevem no mesmo lugar
    tmp = out_path.with_name(f"{out_path.stem}.{os.getpid()}-{threading.get_ident()}.part")
    prefix, popen_kw = _background_popen()
    bg_args = _background_args(info)
    limiter, rate = _limiter(info) if not _local else (None, 0.0)
    paced = bool(limiter) and background_limit(info)[1]
    # O ffmpeg roda em modo "verbose": no fim ele informa quantos bytes leu do arquivo. É
    # com essa medida que o limite do segundo plano é ajustado e que o progresso mostra a
    # velocidade real de leitura.
    cmd = [*prefix, ffmpeg, "-nostdin", "-hide_banner", "-v", "verbose",
           *bg_args, "-i", info.path, "-vn", "-sn", "-dn", *_audio_input_args(info, channel, limiter),
           "-ar", str(sr), "-c:a", "pcm_s16le", "-f", "s16le",
           "-progress", "pipe:1", "-nostats", "-y", str(tmp)]
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, **popen_kw)
    _track_child(proc)
    _tmp_files.add(str(tmp))
    if BACKGROUND["on"]:
        _lower_io_priority(proc)
    err_tail: deque = deque(maxlen=40)        # só o fim do log (o modo verbose fala muito)
    io_stats = [0, 0]                         # bytes lidos, saltos

    def read_err() -> None:
        for raw in proc.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            m = _AVIO_STATS.search(line)
            if m:
                if int(m.group(1)) > io_stats[0]:
                    io_stats[0], io_stats[1] = int(m.group(1)), int(m.group(2))
            elif line:
                err_tail.append(line)
    t = threading.Thread(target=read_err, daemon=True)
    t.start()
    t_start = time.monotonic()
    area0 = _reads_tick(+1, t_start) if not _local else 0.0
    if not _local:
        _reads_tick(+1, t_start, _busy)
    finished = False
    speed = 0.0                               # velocidade real (x tempo real), dita pelo ffmpeg
    too_slow = False
    to_seq = False
    # servidor ainda sem medida: julga a leitura com saltos nos primeiros segundos
    probe_seek = (not _local and not _probed and not limiter and is_network_path(info.path)
                  and _skips_video(info) and "seek" not in (ROOT_MODES.get(storage_root(info.path)) or {})
                  and os.environ.get("MEGASINC_READ_MODE", "").strip().lower() not in ("seek", "seq"))
    try:
        for raw in proc.stdout:
            if cancel is not None and cancel.is_set():
                proc.kill()
                raise Cancelled()
            line = raw.decode("ascii", "ignore").strip()
            if line.startswith("out_time_us="):
                if progress and info.duration > 0:
                    try:
                        us = int(line.split("=", 1)[1])
                        progress(min(1.0, us / 1e6 / info.duration))
                    except ValueError:
                        pass
            elif line.startswith("speed="):
                try:
                    speed = float(line.split("=", 1)[1].strip().rstrip("x"))
                except ValueError:
                    continue
                # arquivo longo e a origem não acompanha o ritmo pedido: em vez de ficar o
                # arquivo inteiro no limite dela, recomeça já no ritmo reduzido (uma vez só,
                # e só se ainda falta bastante)
                spent = time.monotonic() - t_start
                if probe_seek and speed > 0 and spent >= SEEK_PROBE_S:
                    probe_seek = False
                    left = info.duration / speed - spent
                    # bytes/s somando os arquivos lidos agora
                    bps = speed * read_bytes_per_s(info) * max(1, _active["n"])
                    if left >= SEEK_PROBE_S and bps < SEQ_SLOW_SEEK:
                        note_mode(info, "seek", speed * max(1, _active["n"]), bps)
                        if read_mode(info) == "seq":
                            to_seq = True
                            proc.kill()
                            break
                if (limiter and not _repaced and speed > 0 and spent >= REPACE_AFTER
                        and info.duration / speed - spent >= REPACE_AFTER
                        and note_pace(info, rate, speed, read_bytes_per_s(info))):
                    too_slow = True
                    proc.kill()
                    break
        proc.wait()
        finished = not (too_slow or to_seq)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        t_end = time.monotonic()
        area = (_reads_tick(-1, t_end) - area0) if not _local else 0.0
        if not _local:
            _reads_tick(-1, t_end, _busy)
        _untrack_child(proc)
        _tmp_files.discard(str(tmp))
        t.join(timeout=5)
        if not finished:                      # cancelado ou erro: não deixa resto no cache
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    if cancel is not None and cancel.is_set():
        tmp.unlink(missing_ok=True)
        raise Cancelled()
    if too_slow:
        return extract_pcm(info, out_path, sr, cancel, progress, channel, _repaced=True)
    if to_seq:          # servidor lento com saltos: recomeça lendo o arquivo inteiro em sequência
        n = _extract_sequential(info, out_path, sr, cancel, progress, channel)
        if n is not None:
            return n
        return extract_pcm(info, out_path, sr, cancel, progress, channel, _probed=True)
    if proc.returncode != 0:
        tmp.unlink(missing_ok=True)
        lines = list(err_tail)
        if limiter and any(_NO_FILTER.search(ln) for ln in lines):
            BACKGROUND["limiter_ok"] = False         # ffmpeg sem o filtro: segue sem limitar a leitura
            return extract_pcm(info, out_path, sr, cancel, progress, channel, _local=_local)
        errs = [ln for ln in lines if _ERR_LINE.search(ln)]
        raise FFmpegError((errs or lines or ["falha ao decodificar o áudio"])[-1])
    if not _local:
        wall = max(t_end - t_start, 1e-6)
        parallel = max(1.0, area / wall)
        note_read(info, io_stats[0], io_stats[1], t_start, t_end, rate,
                  parallel=parallel, paced=paced or _repaced)
        if limiter and info.duration > 0:
            note_pace(info, rate, speed, io_stats[0] / info.duration)
        elif not limiter:
            note_mode(info, "seek", info.duration / wall * parallel, io_stats[0] / wall * parallel)
    replace_file(tmp, out_path)
    return os.path.getsize(out_path) // 2


def open_pcm(path: Path) -> np.ndarray:
    if os.path.getsize(path) == 0:
        return np.zeros(0, dtype=np.int16)
    return np.memmap(path, dtype=np.int16, mode="r")


def describe_tools() -> str:
    ff = find_tool("ffmpeg") or "não encontrado"
    fp = find_tool("ffprobe") or "não encontrado (usando ffmpeg -i)"
    return f"ffmpeg: {ff}\nffprobe: {fp}"
