"""Instala o painel do Premiere Pro (extensão CEP) para o usuário atual.

O painel vai para a pasta de extensões CEP do usuário e o modo de extensões não
assinadas (PlayerDebugMode) é ativado para as versões de CEP do Premiere 2022+.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

BUNDLE_ID = "com.megasinc.premiere"
CSXS_VERSIONS = range(9, 17)        # CEP 9 (Premiere 2019) … 16 (folga para os próximos)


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


_SKIP = (".debug", ".DS_Store")


def _panel_files(src: Path) -> list[Path]:
    """Arquivos do painel (caminhos relativos), com o manifest por último."""
    files = [f.relative_to(src) for f in sorted(src.rglob("*"))
             if f.is_file() and f.name not in _SKIP and f.suffix != ".map"]
    manifest = Path("CSXS") / "manifest.xml"
    return [f for f in files if f != manifest] + [f for f in files if f == manifest]


def install_panel(dest_root: Path | None = None, debug_mode: bool = True) -> Path:
    """Copia o painel para a pasta de extensões do usuário.

    Nunca apaga a pasta antes: com o Premiere aberto o Windows não deixa remover a pasta
    em uso e o painel ficaria vazio. Cada arquivo é gravado ao lado e trocado de uma vez;
    o manifest (onde está a versão) vai por último, então uma cópia interrompida é
    refeita na próxima vez. Arquivos que não existem mais na versão nova são removidos."""
    src = panel_source()
    dest = (dest_root or extensions_dir()) / BUNDLE_ID
    files = _panel_files(src)
    for rel in files:
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + ".novo")
        shutil.copyfile(src / rel, tmp)
        try:
            os.replace(tmp, target)
        except OSError:
            try:
                tmp.unlink()
            except OSError:
                pass
            raise
    keep = {(dest / rel) for rel in files}
    for f in sorted(dest.rglob("*"), reverse=True):          # restos de versões antigas
        try:
            if f.is_file() and f not in keep:
                f.unlink()
            elif f.is_dir() and not any(f.iterdir()):
                f.rmdir()
        except OSError:
            pass
    if debug_mode:
        enable_debug_mode()
    return dest


def _manifest_version(folder: Path) -> str | None:
    try:
        text = (folder / "CSXS" / "manifest.xml").read_text(encoding="utf-8")
    except OSError:
        return None
    m = re.search(r'ExtensionBundleVersion="([^"]+)"', text)
    return m.group(1) if m else None


def _ver(v: str) -> tuple:
    return tuple(int(x) if x.isdigit() else 0 for x in v.split("."))


def installed_version(dest_root: Path | None = None) -> str | None:
    """Versão do painel instalado para este usuário (None = não instalado)."""
    return _manifest_version((dest_root or extensions_dir()) / BUNDLE_ID)


def bundled_version() -> str | None:
    try:
        return _manifest_version(panel_source())
    except FileNotFoundError:
        return None


def update_if_outdated(dest_root: Path | None = None) -> str | None:
    """Se o painel JÁ está instalado e é mais antigo que o que vem neste app, atualiza
    (no Mac o app é trocado arrastando para Aplicativos e o painel ficava para trás).
    Nunca instala por conta própria nem volta versão. Retorna a versão nova ou None."""
    try:
        cur, new = installed_version(dest_root), bundled_version()
        if not cur or not new or _ver(new) <= _ver(cur):
            return None
        install_panel(dest_root)
        return new
    except Exception:  # noqa: BLE001
        return None


def ensure_installed(dest_root: Path | None = None) -> str | None:
    """Instala ou atualiza o painel para ESTE usuário (chamado pelo instalador do Windows
    ao abrir o app no fim da instalação: quando a instalação é feita com outra conta de
    administrador, o painel copiado pelo instalador vai parar no perfil errado)."""
    try:
        cur, new = installed_version(dest_root), bundled_version()
        if new and (cur is None or _ver(new) > _ver(cur)):
            install_panel(dest_root)
            return new
    except Exception:  # noqa: BLE001
        pass
    return None


def uninstall_panel(dest_root: Path | None = None) -> bool:
    dest = (dest_root or extensions_dir()) / BUNDLE_ID
    if dest.exists():
        shutil.rmtree(dest)
        return True
    return False
