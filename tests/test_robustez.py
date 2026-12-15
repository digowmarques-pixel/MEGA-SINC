"""Robustez do motor: cache, processos filhos, arquivos fora do padrão e aparelhos
misturados na mesma pasta (requer ffmpeg e scipy)."""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import pytest

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg ausente")

from megasinc import media as M  # noqa: E402
from megasinc.engine import SyncEngine, SyncOptions  # noqa: E402
from megasinc.media import MediaInfo  # noqa: E402
from megasinc.project import Clip, Project, Status, infer_devices  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def media(tmp_path_factory):
    from make_test_media import main
    out = tmp_path_factory.mktemp("media")
    main(str(out))
    return out


@pytest.fixture(scope="module")
def event(tmp_path_factory):
    """Duas câmeras (P1458xxx e P1018xxx), clipes curtos, música repetitiva."""
    from make_event_media import main as make_event
    out = tmp_path_factory.mktemp("ev")
    truth = make_event(str(out), total=900.0, seed=13, video=False)
    return out, truth


def _positions_ok(project, name_truth):
    """(posicionados, errados): dentro de cada bloco as posições têm de bater com a verdade."""
    groups = defaultdict(list)
    for c in project.all_clips():
        if c.is_synced:
            m = re.match(r"bloco (\d+)", c.message or "")
            groups[m.group(1) if m else "main"].append(c)
    wrong = 0
    for cs in groups.values():
        d = np.array([c.placement() - name_truth[c.name] for c in cs])
        wrong += int((np.abs(d - np.median(d)) > 0.1).sum())
    return sum(len(v) for v in groups.values()), wrong


# ------------------------------------------------------------------ cache
def test_cache_quebrado_se_recupera(media, tmp_path):
    """Processo encerrado no meio de uma gravação deixava um .npy pela metade e o clipe
    ficava com erro para sempre."""
    cache = tmp_path / "cache"

    def run():
        p = Project()
        p.add_paths([str(media)])
        rep = SyncEngine(p, SyncOptions(cache_dir=cache, timeline_clock="reference")).run()
        return rep, {c.name: c.placement() for c in p.all_clips() if c.is_synced}

    rep1, pos1 = run()
    assert rep1.synced == 5 and rep1.errors == 0
    feats = sorted(cache.glob("*.feat.npy"))
    waves = sorted(cache.glob("*.wave.npy"))
    feats[0].write_bytes(feats[0].read_bytes()[:300])        # truncado
    feats[1].write_bytes(b"lixo")                            # não é .npy
    waves[0].write_bytes(b"")
    np.save(feats[2], np.zeros((5, 7), np.float32))          # features de outro áudio
    rep2, pos2 = run()
    assert rep2.synced == 5 and rep2.errors == 0
    assert all(abs(pos1[k] - pos2[k]) < 1e-6 for k in pos1)
    assert not list(cache.glob("*.tmp")) and not list(cache.glob("*.part"))


def test_gravacao_segura_no_cache(tmp_path, monkeypatch):
    """Se o destino estiver preso por outro processo (Windows), vale o arquivo que já
    existe e o temporário é descartado."""
    dst, tmp = tmp_path / "a.pcm", tmp_path / "a.1-2.part"
    dst.write_bytes(b"pronto")
    tmp.write_bytes(b"pronto")

    def denied(*_a):
        raise PermissionError(13, "em uso por outro processo")
    monkeypatch.setattr(M.os, "replace", denied)
    M.replace_file(tmp, dst, tries=2)
    assert dst.read_bytes() == b"pronto" and not tmp.exists()
    dst.unlink()
    tmp.write_bytes(b"x")
    with pytest.raises(PermissionError):                     # sem destino: o erro aparece
        M.replace_file(tmp, dst, tries=2)


def test_limpeza_do_cache(tmp_path):
    now = time.time()
    old, part, stale, big1, big2 = (tmp_path / n for n in
                                    ("velho.pcm", "a.1-2.part", "b.3-4.part", "g1.pcm", "g2.pcm"))
    for f in (old, part, stale):
        f.write_bytes(b"x" * 10)
    big1.write_bytes(b"x" * 600)
    big2.write_bytes(b"x" * 600)
    os.utime(old, (now - 9 * 86400, now - 9 * 86400))        # mais de 7 dias
    os.utime(stale, (now - 7 * 3600, now - 7 * 3600))        # resto de análise interrompida
    os.utime(big1, (now - 3600, now - 3600))                 # o menos usado dos grandes
    M.cleanup_cache(tmp_path, max_bytes=1000)
    left = sorted(f.name for f in tmp_path.iterdir())
    assert left == ["a.1-2.part", "g2.pcm"], left


# ------------------------------------------------------------------ processos filhos
@pytest.mark.skipif(sys.platform == "win32", reason="sinal POSIX")
def test_motor_encerrado_leva_o_ffmpeg(tmp_path):
    """O painel encerra o motor ao cancelar/pausar: o ffmpeg não pode continuar lendo a
    mídia sozinho, nem deixar resto no cache."""
    import wave
    wav = tmp_path / "longo_megasinc_teste.wav"
    rng = np.random.default_rng(1)
    with wave.open(str(wav), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(48000)
        for _ in range(30):                                  # 30 min
            w.writeframes((rng.standard_normal(48000 * 60) * 3000).astype("<i2").tobytes())
    env = dict(os.environ, TMPDIR=str(tmp_path), TEMP=str(tmp_path), TMP=str(tmp_path))
    proc = subprocess.Popen([sys.executable, "-m", "megasinc", "prepare", "--machine",
                             "--background", str(wav)], cwd=ROOT, env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def ffmpegs():
        r = subprocess.run(["pgrep", "-f", "ffmpeg.*" + wav.name], capture_output=True, text=True)
        return [int(x) for x in r.stdout.split()]
    try:
        for _ in range(100):
            if ffmpegs():
                break
            time.sleep(0.1)
        assert ffmpegs(), "o ffmpeg não chegou a começar"
        proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=10)
        for _ in range(30):
            if not ffmpegs():
                break
            time.sleep(0.1)
        assert not ffmpegs(), "o ffmpeg continuou rodando depois de o motor ser encerrado"
        cache = tmp_path / "mega_sinc_cache"
        assert not list(cache.glob("*.part")), "sobrou resto da análise interrompida"
    finally:
        if proc.poll() is None:
            proc.kill()
        for pid in ffmpegs():
            os.kill(pid, signal.SIGKILL)


def test_segundo_plano_limita_pelo_que_e_lido(media, tmp_path):
    """Em MOV/MP4 o ffmpeg pula o vídeo: o limite de leitura conta só o áudio (antes
    contava o arquivo inteiro e a análise em segundo plano ficava em tempo real)."""
    mov = M.probe(str(sorted((media / "camA").iterdir())[0]))
    wav = M.probe(str(sorted((media / "recorder").iterdir())[0]))
    assert "mov" in mov.format_name and mov.audio_bitrate > 0
    total = os.path.getsize(mov.path) / mov.duration
    assert 0 < M.read_bytes_per_s(mov) < total
    assert M.read_bytes_per_s(wav) == pytest.approx(os.path.getsize(wav.path) / wav.duration)
    big = MediaInfo(path=mov.path, duration=mov.duration, has_video=True, has_audio=True,
                    audio_channels=4, format_name="mov,mp4,m4a,3gp,3g2,mj2", audio_bitrate=4608000)
    M.set_background(True, bytes_per_s=12e6)
    try:
        args = M._background_args(big)
    finally:
        M.set_background(False)
    rate = float(args[args.index("-readrate") + 1])
    assert 15 < rate <= 100, rate            # áudio PCM 4 canais: ~19x o tempo real em rede


# ------------------------------------------------------------------ arquivos fora do padrão
def test_lista_do_painel_nao_perde_arquivos(media, tmp_path):
    """Mídia offline e extensão desconhecida voltam no resultado (com o motivo) em vez de
    sumirem: no modo timeline o painel apagava esses clipes da sequência."""
    odd = tmp_path / "CAMB_9999.xyz"
    shutil.copy2(media / "camB" / "CAMB_0001.mov", odd)
    missing = media / "camB" / "NAO_EXISTE.mov"
    lst = tmp_path / "lista.txt"
    lst.write_text("\n".join([str(media / "camA" / "CAMA_0001.mov"),
                              str(media / "recorder" / "REC_0001.wav"),
                              "Trilha V2\t" + str(odd), "Trilha V2\t" + str(missing)]),
                   encoding="utf-8")
    env = dict(os.environ, TMPDIR=str(tmp_path), TEMP=str(tmp_path), TMP=str(tmp_path))
    r = subprocess.run([sys.executable, "-m", "megasinc", "sync", "--list", str(lst), "--machine",
                        "--no-clock"], cwd=ROOT, capture_output=True, text=True, timeout=300, env=env)
    res = json.loads(r.stdout.strip().splitlines()[-1])
    assert res["type"] == "result" and res["version"]
    by = {c["name"]: c for c in res["clips"]}
    assert set(by) == {"CAMA_0001.mov", "REC_0001.wav", "CAMB_9999.xyz", "NAO_EXISTE.mov"}
    assert by["NAO_EXISTE.mov"]["status"] == Status.ERROR
    assert "offline" in by["NAO_EXISTE.mov"]["message"]
    assert by["CAMB_9999.xyz"]["synced"], "extensão desconhecida com áudio válido sincroniza"
    # arrastar uma pasta continua aceitando só mídia conhecida
    p = Project()
    p.add_paths([str(tmp_path)])
    assert not p.all_clips()


def test_url_de_arquivo_para_o_premiere(monkeypatch):
    import ntpath
    from megasinc.export import xmeml
    assert xmeml.path_url("/Volumes/JOB 1/a b.mov") == "file://localhost/Volumes/JOB%201/a%20b.mov"
    monkeypatch.setattr(xmeml.os.path, "abspath", ntpath.abspath)       # como no Windows
    assert xmeml.path_url(r"C:\Job\CAM 01\a.mov") == "file://localhost/C:/Job/CAM%2001/a.mov"
    assert xmeml.path_url(r"\\192.168.5.5\PRODUCAO\CAM 01\a.mov") == \
        "file://192.168.5.5/PRODUCAO/CAM%2001/a.mov"
    assert xmeml.path_url(r"Z:\CAM 01\a.mov").startswith("file://localhost/Z:/")   # unidade mapeada fica


# ------------------------------------------------------------------ aparelhos misturados
def _clip(name, created=None, dur=30.0, src="meta"):
    c = Clip(path="/m/" + name)
    c.info = MediaInfo(path=c.path, duration=dur, has_video=True, has_audio=True,
                       created=created, created_src=src if created is not None else "")
    return c


def test_reconhece_aparelhos_pela_numeracao_e_horario():
    names = lambda groups: sorted(sorted(c.name for c in g) for g in groups)  # noqa: E731
    # Lumix: numerações muito distantes = duas câmeras, mesmo sem horário
    lumix = [_clip(f"P1458{100 + k}.MOV") for k in range(3)] + [_clip(f"P1018{100 + k}.MOV") for k in range(3)]
    assert len(infer_devices(lumix)) == 2
    # dois celulares IMG_: mesma numeração "próxima", mas gravaram ao mesmo tempo
    phones = [_clip("IMG_4012.MOV", 1000), _clip("IMG_4013.MOV", 1100),
              _clip("IMG_9811.MOV", 1010), _clip("IMG_9812.MOV", 1090)]
    assert names(infer_devices(phones)) == [["IMG_4012.MOV", "IMG_4013.MOV"], ["IMG_9811.MOV", "IMG_9812.MOV"]]
    # a mesma câmera: numeração reiniciada (cartão novo), gravações uma depois da outra
    reset = [_clip("C9950.MP4", 1000), _clip("C9951.MP4", 1100), _clip("C0001.MP4", 5000), _clip("C0002.MP4", 5100)]
    assert len(infer_devices(reset)) == 1
    # GoPro: capítulos GX01/GX02 da mesma gravação são o mesmo aparelho
    gopro = [_clip("GX010123.MP4", 1000, 700), _clip("GX020123.MP4", 1700, 700), _clip("GX030123.MP4", 2400, 300)]
    assert len(infer_devices(gopro)) == 1
    # prefixos diferentes na mesma trilha, sem horário: confia no agrupamento do usuário
    assert len(infer_devices([_clip("A001_C001.mov"), _clip("A002_C001.mov")])) == 1
    # ...mas se gravaram ao mesmo tempo são aparelhos diferentes
    assert len(infer_devices([_clip("CAMA_0001.mov", 1000), _clip("CAMB_0001.mov", 1005)])) == 2
    # horário vindo da data do arquivo (não do metadado) não serve de prova
    assert len(infer_devices([_clip("IMG_4012.MOV", 1000, src="file"), _clip("IMG_9811.MOV", 1010, src="file")])) == 1
    assert len(infer_devices([_clip("solo.mov")])) == 1


def test_duas_cameras_na_mesma_pasta(event, tmp_path):
    """Tudo copiado para uma pasta só: antes nada sincronizava (os clipes pareciam ser do
    mesmo aparelho). Agora as duas câmeras são reconhecidas e o resultado é o mesmo de
    pastas separadas — sem nenhuma sincronia errada."""
    root, truth = event
    name_truth = {Path(k).name: v["start"] for k, v in truth.items()}
    one = tmp_path / "junto"
    one.mkdir()
    for f in root.rglob("*.MOV"):
        shutil.copy2(f, one / f.name)
    opts = dict(use_clock=False, cache_dir=tmp_path / "cache")
    sep = Project()
    sep.add_paths([str(root / "P"), str(root / "Q")])
    SyncEngine(sep, SyncOptions(**opts)).run()
    logs = []
    tog = Project()
    tog.add_paths([str(one)])
    assert len(tog.tracks) == 1
    SyncEngine(tog, SyncOptions(**opts), log=logs.append).run()
    assert len(tog.tracks) == 2, [t.name for t in tog.tracks]
    assert any("mistura 2 aparelhos" in m for m in logs)
    for t in tog.tracks:                         # cada faixa nova é uma câmera só
        assert len({c.name[:5] for c in t.clips}) == 1
    placed_sep, wrong_sep = _positions_ok(sep, name_truth)
    placed_tog, wrong_tog = _positions_ok(tog, name_truth)
    assert wrong_sep == 0 and wrong_tog == 0
    assert placed_tog == placed_sep and placed_tog >= 0.6 * len(name_truth)


def test_um_aparelho_so_nao_inventa_sincronia(event, tmp_path):
    """Só os clipes de UMA câmera (com salto de numeração no meio): não há o que
    sincronizar, e música repetida não pode virar sincronia falsa."""
    root, _truth = event
    solo = tmp_path / "solo"
    solo.mkdir()
    for k, f in enumerate(sorted((root / "P").glob("*.MOV"))):
        shutil.copy2(f, solo / f"C{(1 if k < 6 else 901) + k:04d}.MOV")
    p = Project()
    p.add_paths([str(solo)])
    logs = []
    rep = SyncEngine(p, SyncOptions(use_clock=False, cache_dir=tmp_path / "cache"), log=logs.append).run()
    assert len(p.tracks) == 1 and rep.synced == 0
    assert any("mesmo aparelho" in m for m in logs)
    assert all("mesmo aparelho" in c.message for c in p.all_clips())


# ------------------------------------------------------------------ painel instalado
def test_painel_instalado_e_atualizado_sozinho(tmp_path):
    from megasinc.panel_install import (bundled_version, install_panel, installed_version,
                                        update_if_outdated)
    assert update_if_outdated(tmp_path) is None              # não instalado: não instala por conta
    assert installed_version(tmp_path) is None
    dest = install_panel(tmp_path, debug_mode=False)
    new = bundled_version()
    assert installed_version(tmp_path) == new
    assert update_if_outdated(tmp_path) is None              # em dia
    man = dest / "CSXS" / "manifest.xml"
    man.write_text(man.read_text(encoding="utf-8").replace(
        f'ExtensionBundleVersion="{new}"', 'ExtensionBundleVersion="1.0.0"'), encoding="utf-8")
    (dest / "js" / "velho.js").write_text("// resto de versão antiga")
    import megasinc.panel_install as pi
    orig = pi.enable_debug_mode
    pi.enable_debug_mode = lambda: []                        # não mexe no registro nos testes
    try:
        assert update_if_outdated(tmp_path) == new
    finally:
        pi.enable_debug_mode = orig
    assert installed_version(tmp_path) == new
    assert not (dest / "js" / "velho.js").exists()
    man.write_text(man.read_text(encoding="utf-8").replace(
        f'ExtensionBundleVersion="{new}"', 'ExtensionBundleVersion="99.0.0"'), encoding="utf-8")
    assert update_if_outdated(tmp_path) is None              # nunca volta versão
