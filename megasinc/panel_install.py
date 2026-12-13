"""Instala o painel do Premiere Pro (extensão CEP) para o usuário atual.

O painel vai para a pasta de extensões CEP do usuário e o modo de extensões não
assinadas (PlayerDebugMode) é ativado para as versões de CEP do Premiere 2022+.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

BUNDLE_ID = "com.megasinc.premiere"
CSXS_VERSIONS = range(9, 14)        # CEP 9 (Premiere 2019) … 13


def panel_source() -> Path:
    """Pasta do painel dentro do app empacotado ou no repositório."""
    cands = []
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
        cands += [base / "premiere-panel", Path(sys.executable).parent / "premiere-panel",
                  Path(sys.executable).resolve().parent.parent / "Resources" / "premiere-panel"]
    cands.append(Path(__file__).resolve().parent.parent / "premiere-panel")
    for c in cands:
        if (c / "CSXS" / "manifest.xml").is_file():
            return c
    raise FileNotFoundError("Pasta do painel do Premiere não encontrada no pacote.")


def extensions_dir() -> Path:
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Adobe" / "CEP" / "extensions"
    if sys.platform == "win32":
        return Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming")) / \
            "Adobe" / "CEP" / "extensions"
    return Path.home() / ".config" / "Adobe" / "CEP" / "extensions"   # só para testes


def enable_debug_mode() -> list[str]:
    """Permite carregar extensões não assinadas (necessário para o painel)."""
    done = []
    if sys.platform == "darwin":
        for v in CSXS_VERSIONS:
            r = subprocess.run(["defaults", "write", f"com.adobe.CSXS.{v}", "PlayerDebugMode",
                                "1"], capture_output=True)
            if r.returncode == 0:
                done.append(f"CSXS.{v}")
    elif sys.platform == "win32":
        import winreg  # type: ignore
        for v in CSXS_VERSIONS:
            key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"Software\Adobe\CSXS.{v}")
            winreg.SetValueEx(key, "PlayerDebugMode", 0, winreg.REG_SZ, "1")
            winreg.CloseKey(key)
            done.append(f"CSXS.{v}")
    return done


def install_panel(dest_root: Path | None = None, debug_mode: bool = True) -> Path:
    src = panel_source()
    dest = (dest_root or extensions_dir()) / BUNDLE_ID
    if dest.exists():
        shutil.rmtree(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src, dest, ignore=shutil.ignore_patterns(".debug", "*.map", ".DS_Store"))
    if debug_mode:
        enable_debug_mode()
    return dest


def uninstall_panel(dest_root: Path | None = None) -> bool:
    dest = (dest_root or extensions_dir()) / BUNDLE_ID
    if dest.exists():
        shutil.rmtree(dest)
        return True
    return False
