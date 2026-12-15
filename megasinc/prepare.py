"""Preparação de um clipe: extrai o áudio de análise, calcula as features de
sincronia e a forma de onda para exibição. Tudo fica em cache em disco, então a
preparação feita ao adicionar os arquivos deixa o "Sincronizar" quase instantâneo."""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Callable, Optional

import numpy as np

from .analysis import HOP, N_BANDS, NFFT, compute_features
from .media import (ANALYSIS_SR, MediaInfo, cache_key, extract_pcm, open_pcm, probe,
                    replace_file)
from .project import Clip

INFO_VERSION = 2          # muda quando o MediaInfo ganha campos que precisam ser relidos

WAVE_RATE = 100   # pontos de forma de onda por segundo


def compute_waveform(pcm: np.ndarray, rate: int = WAVE_RATE) -> np.ndarray:
    """Pico absoluto por bloco, normalizado para 0..1 (float16)."""
    block = ANALYSIS_SR // rate
    n = len(pcm) // block
    if n == 0:
        return np.zeros(0, dtype=np.float16)
    out = np.empty(n, dtype=np.float32)
    step = 360_000          # processa em pedaços para não carregar tudo
    for i in range(0, n, step):
        j = min(n, i + step)
        x = np.asarray(pcm[i * block: j * block], dtype=np.float32).reshape(j - i, block)
        out[i:j] = np.abs(x).max(axis=1)
    ref = float(np.percentile(out, 99.5)) if n > 10 else float(out.max())
    if ref <= 0:
        ref = 1.0
    return np.clip(out / ref, 0, 1).astype(np.float16)


def save_npy(path: Path, arr: np.ndarray) -> None:
    """Grava de forma atômica: se o processo for encerrado no meio (o painel do Premiere
    cancela análises a toda hora), não sobra um arquivo pela metade no cache."""
    tmp = path.with_name(f"{path.name}.{os.getpid()}-{threading.get_ident()}.tmp")
    try:
        with open(tmp, "wb") as f:
            np.save(f, arr)
        replace_file(tmp, path)
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def load_npy(path: Path) -> Optional[np.ndarray]:
    """Lê do cache; arquivo quebrado é apagado e tratado como "não existe"."""
    if not path.exists():
        return None
    try:
        return np.load(path)
    except Exception:  # noqa: BLE001
        try:
            path.unlink()
        except OSError:
            pass
        return None


def _features_fit(feat: np.ndarray, n_samples: int) -> bool:
    """As features guardadas correspondem a este áudio?"""
    expected = 0 if n_samples < NFFT else 1 + (n_samples - NFFT) // HOP
    return feat.ndim == 2 and feat.shape[0] == N_BANDS and feat.shape[1] == expected


def probe_cached(path: str, cache_dir: Path) -> MediaInfo:
    """Metadados do arquivo, guardados junto da análise: na próxima vez não é preciso
    abrir o arquivo de novo (com mídia em servidor, cada ffprobe é uma ida à rede)."""
    try:
        f = Path(cache_dir) / f"{cache_key(str(path))}.info.json"
    except OSError:
        return probe(path)                       # arquivo não existe: o erro vem daqui
    try:
        d = json.loads(f.read_text(encoding="utf-8"))
        if d.pop("_v", None) == INFO_VERSION:
            info = MediaInfo.from_dict(d)
            info.path = str(path)
            return info
    except (OSError, ValueError, TypeError, KeyError):
        pass
    info = probe(path)
    try:
        d = info.to_dict()
        d["_v"] = INFO_VERSION
        tmp = f.with_name(f"{f.name}.{os.getpid()}-{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(d), encoding="utf-8")
        replace_file(tmp, f)
    except (OSError, TypeError, ValueError):
        pass
    return info


def cache_paths(clip: Clip, cache_dir: Path, channel: Optional[int] = None):
    key = cache_key(clip.path) + (f"_c{channel}" if channel else "")
    return (cache_dir / f"{key}.pcm", cache_dir / f"{key}.feat.npy",
            cache_dir / f"{key}.wave.npy")


def prepare_clip(clip: Clip, cache_dir: Path, cancel: Optional[threading.Event] = None,
                 progress: Optional[Callable[[float], None]] = None,
                 channel: Optional[int] = None):
    """Garante metadados, PCM, features e forma de onda do clipe.
    Retorna (pcm, features) — ou (None, None) se o arquivo não tem áudio."""
    if clip.info is None:
        clip.info = probe_cached(clip.path, cache_dir)
    if not clip.info.has_audio:
        clip.prep = 1.0
        return None, None
    pcm_path, feat_path, wave_path = cache_paths(clip, cache_dir, channel)

    def rep(f: float) -> None:
        clip.prep = 0.9 * f
        if progress:
            progress(clip.prep)

    if not pcm_path.exists():
        extract_pcm(clip.info, pcm_path, cancel=cancel, progress=rep, channel=channel)
    else:
        try:
            os.utime(pcm_path)                 # marca como usado (limpeza por idade)
        except OSError:
            pass
    pcm = open_pcm(pcm_path)
    feat = load_npy(feat_path)
    if feat is None or not _features_fit(feat, len(pcm)):
        feat = compute_features(pcm)
        save_npy(feat_path, feat)
    if clip.wave is None:
        clip.wave = load_npy(wave_path)
        if clip.wave is None:
            clip.wave = compute_waveform(pcm)
            save_npy(wave_path, clip.wave)
    if len(pcm) and not clip.info.has_video:
        clip.info.duration = len(pcm) / ANALYSIS_SR   # duração exata
    clip.prep = 1.0
    if progress:
        progress(1.0)
    return pcm, feat
