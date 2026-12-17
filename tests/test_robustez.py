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


def test_segundo_plano_mede_o_que_le(media, tmp_path, monkeypatch):
    """O limite de leitura em segundo plano vem do que o ffmpeg leu de verdade em arquivos
    do mesmo tipo (a estimativa antiga errava até 19x em MP4 com áudio AAC)."""
    from collections import deque
    monkeypatch.setattr(M, "READ_STATS", {})
    monkeypatch.setattr(M, "READ_LOG", deque(maxlen=16))
    monkeypatch.setattr(M, "_read_stats_file", None)
    big = MediaInfo(path=str(tmp_path / "nao_existe.mov"), duration=60.0, has_video=True,
                    has_audio=True, audio_channels=4, audio_streams=1, video_codec="h264",
                    audio_codec="pcm_s24le", format_name="mov,mp4,m4a,3gp,3g2,mj2",
                    audio_bitrate=4608000)
    # 1º arquivo de um tipo: palpite para o pior caso (áudio + um bloco de 32 kB por quadro)
    guess = M.read_bytes_per_s(big)
    assert guess == pytest.approx(576000 + 32768 * 30)
    M.set_background(True, bytes_per_s=12e6)
    try:
        assert M.background_rate(big) == pytest.approx(12e6 / guess)
        # depois de medir (o ffmpeg leu 986 kB por segundo de mídia), o limite usa a medida
        stats = tmp_path / "leitura-medida.json"
        M.load_read_stats(stats)
        M.note_read(big, 986_000 * 60, 1799, 100.0, 105.4, 7.7)
        assert M.read_bytes_per_s(big) == pytest.approx(986_000 * 1.1)
        assert M.background_rate(big) == pytest.approx(12e6 / (986_000 * 1.1))
        assert M.READ_LOG[-1]["bytes"] == 986_000 * 60 and M.READ_LOG[-1]["seeks"] == 1799
        assert M.recent_read_rate()[0] == pytest.approx(986_000 * 60 / 5.4)          # 10,9 MB/s
        # arquivo que custa pouco para ler: rápido, mas nunca acima de 100x o tempo real
        light = MediaInfo(path=big.path, duration=60.0, has_video=True, has_audio=True, audio_channels=2,
                          video_codec="h264", audio_codec="aac", format_name="mov,mp4,m4a,3gp,3g2,mj2")
        M.note_read(light, 64_000 * 60, 120, 0.0, 1.0, 12.0)
        assert M.background_rate(light) == 100.0                                       # seria 170x: teto de 100x
        M.note_read(light, 20_000 * 60, 60, 0.0, 1.0, 12.0)                            # mais leve ainda...
        light2 = MediaInfo(path=big.path, duration=60.0, has_video=True, has_audio=True, audio_channels=2,
                           video_codec="hevc", audio_codec="aac", format_name="mov,mp4,m4a,3gp,3g2,mj2")
        M.note_read(light2, 20_000 * 60, 60, 0.0, 1.0, 12.0)
        assert M.background_rate(light2) == 100.0                                       # ...nunca acima de 100x
        # MTS não tem como saltar o vídeo: lê tudo, devagar
        files = sorted((media / "camA").iterdir())
        ts = MediaInfo(path=str(files[0]), duration=60.0, has_video=True,
                       has_audio=True, format_name="mpegts", video_codec="h264", audio_codec="ac3")
        size = os.path.getsize(ts.path)
        assert M.read_bytes_per_s(ts) == pytest.approx(size / 60.0)
        # ...e, depois de medido que o tipo é lido por inteiro, vale o tamanho de CADA arquivo
        # (um clipe com o dobro da taxa de vídeo não pode passar do limite)
        M.note_read(ts, size, 0, 0.0, 1.0, 12.0)
        assert M.READ_STATS[M.read_signature(ts)]["frac"] == pytest.approx(1.0)
        ts2 = MediaInfo(**{**ts.__dict__, "duration": 30.0})                 # mesmo tipo, dobro da taxa
        assert M.read_bytes_per_s(ts2) == pytest.approx(size / 30.0 * 1.05)
        # a medida fica guardada entre sessões
        saved = json.loads(stats.read_text(encoding="utf-8"))["types"]
        assert saved[M.read_signature(big)]["per_s"] == pytest.approx(986_000)
        monkeypatch.setattr(M, "READ_STATS", {})
        M.load_read_stats(stats)
        assert M.read_bytes_per_s(big) == pytest.approx(986_000 * 1.1)
    finally:
        M.set_background(False)


def test_segundo_plano_informa_a_leitura_real(media, tmp_path):
    """O motor diz ao painel quanto leu de cada arquivo (medido pelo ffmpeg)."""
    f = sorted((media / "camB").iterdir())[0]
    env = dict(os.environ, TMPDIR=str(tmp_path), TEMP=str(tmp_path), TMP=str(tmp_path))
    # caminho relativo e com barras "ao contrário", como um painel pode mandar
    rel = os.path.relpath(f, ROOT).replace(os.sep, "/")
    r = subprocess.run([sys.executable, "-m", "megasinc", "prepare", "--machine", "--background", rel],
                       cwd=ROOT, capture_output=True, text=True, timeout=300, env=env)
    assert r.returncode == 0, r.stderr
    events = [json.loads(ln) for ln in r.stdout.strip().splitlines()]
    prog = [e for e in events if e["type"] == "progress"][-1]
    assert 0 < prog["read_bytes"] <= os.path.getsize(f) * 1.05 and prog["read_seconds"] > 0
    assert prog["read_rate"] == pytest.approx(prog["read_bytes"] / prog["read_seconds"], rel=0.1)
    assert prog["network"] is False
    assert events[-1]["type"] == "result" and events[-1]["prepared"] == 1
    stats = json.loads((tmp_path / "mega_sinc_cache" / "leitura-medida.json").read_text(encoding="utf-8"))
    assert len(stats["types"]) == 1 and list(stats["types"].values())[0]["per_s"] > 0
    assert stats["pace"] == {}                      # disco acompanhou: ritmo normal
    # arquivo que não existe: o erro continua claro mesmo com o log detalhado do ffmpeg
    r = subprocess.run([sys.executable, "-m", "megasinc", "prepare", "--machine", "--background",
                        "--list", str(tmp_path / "l.txt")], cwd=ROOT, capture_output=True, text=True,
                       timeout=60, env=env, input="") if (tmp_path / "l.txt").write_text(
                           str(tmp_path / "sumiu.mov"), encoding="utf-8") else None
    res = json.loads(r.stdout.strip().splitlines()[-1])
    assert res["prepared"] == 0 and "não encontrado" in res["failed"][0]["error"]


def test_velocidades_da_escuta(tmp_path, monkeypatch):
    """Leve / Normal / Rápida: limites em disco local e em rede (gigabit ~ 110 MB/s)."""
    monkeypatch.setattr(M, "READ_STATS", {})
    info = MediaInfo(path=r"\\servidor\job\CAM 01\P1457001.MOV", duration=120.0, has_video=True,
                     has_audio=True, audio_channels=4, format_name="mov,mp4,m4a,3gp,3g2,mj2",
                     audio_bitrate=4608000, video_codec="h264", audio_codec="pcm_s24le")
    local = MediaInfo(**{**info.__dict__, "path": str(tmp_path / "P1457001.MOV")})
    M.note_read(info, 1_000_000 * 120, 3600, 0.0, 10.0, 10.0)  # medido: 1 MB por segundo de mídia
    try:
        M.set_background(True, speed="light")
        assert M.background_rate(info) == pytest.approx(12e6 / 1.1e6)      # ~11x: 12 MB/s na rede
        assert M.background_rate(local) == pytest.approx(30e6 / 1.1e6)
        M.set_background(True, speed="normal")
        assert M.background_rate(info) == pytest.approx(40e6 / 1.1e6)      # ~36x: 40 MB/s na rede
        assert M._limiter(info) == ("arealtime=speed=36.36:limit=36.36", pytest.approx(40e6 / 1.1e6))
        assert M._background_args(info) == ["-threads", "1"]
        # o filtro entra no fim da cadeia de áudio em todos os modos de canal
        multi = MediaInfo(**{**info.__dict__, "audio_streams": 4, "audio_channels": 1})
        lim = "arealtime=speed=36.36:limit=36.36"
        assert M._audio_input_args(info, None, lim) == ["-map", "0:a:0", "-ac", "1", "-af", lim]
        assert M._audio_input_args(info, 2, lim) == ["-map", "0:a:0", "-af", "pan=mono|c0=c1," + lim]
        assert M._audio_input_args(multi, 3, lim) == ["-map", "0:a:2", "-ac", "1", "-af", lim]
        assert M._audio_input_args(multi, None, lim)[1].endswith(f"amix=inputs=4:duration=longest,{lim}[aout]")
        M.set_background(True, speed="fast")
        assert M._limiter(info) == (None, 0.0)                             # sem limite
        assert M._background_args(info) == ["-threads", "1"]
    finally:
        M.set_background(False)
    assert M._background_args(info) == [] and M._limiter(info) == (None, 0.0)


def test_limite_de_leitura_e_respeitado_de_verdade(tmp_path):
    """Mede a escuta em segundo plano de ponta a ponta: a leitura real fica perto do limite.

    Nas versões 1.7.1 a 1.8.0 o limite usava a opção -readrate do ffmpeg; com o ffmpeg novo
    (o que vai no instalador) ela desaba para ~2x o tempo real quando se pede mais que
    poucas vezes — a escuta lia ~2 MB/s em vez de 12 a 30. O limite agora é um filtro."""
    import wave
    wav = tmp_path / "longo.wav"
    rng = np.random.default_rng(7)
    with wave.open(str(wav), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(48000)
        w.writeframes((rng.standard_normal(48000 * 120) * 3000).astype("<i2").tobytes())
    limit = 2_880_000                        # 30x o tempo real para este arquivo (96 kB/s)
    env = dict(os.environ, TMPDIR=str(tmp_path), TEMP=str(tmp_path), TMP=str(tmp_path),
               MEGASINC_BG_BYTES=str(limit))
    r = subprocess.run([sys.executable, "-m", "megasinc", "prepare", "--machine", "--background", str(wav)],
                       cwd=ROOT, capture_output=True, text=True, timeout=300, env=env)
    assert r.returncode == 0, r.stderr
    prog = [e for e in map(json.loads, r.stdout.strip().splitlines()) if e.get("read_bytes")][-1]
    assert prog["read_bytes"] >= 0.95 * wav.stat().st_size
    assert 0.6 * limit < prog["read_rate"] < 1.25 * limit, prog      # 120 s de áudio em ~4 s


def test_ritmo_cai_quando_a_origem_nao_acompanha(tmp_path, monkeypatch):
    """O limite em MB/s não protege um servidor lento (um NAS de discos rígidos satura com
    os saltos de um arquivo de câmera muito antes de 40 MB/s). Quando o ffmpeg anda bem
    abaixo da velocidade pedida, as próximas leituras usam só parte do que a origem entregou."""
    monkeypatch.setattr(M, "READ_STATS", {})
    monkeypatch.setattr(M, "PACE", {})
    monkeypatch.setattr(M, "_read_stats_file", None)
    net = MediaInfo(path=r"\\nas\job\CAM 01\P1457001.MOV", duration=120.0, has_video=True,
                    has_audio=True, audio_channels=4, format_name="mov,mp4,m4a,3gp,3g2,mj2",
                    audio_bitrate=4608000, video_codec="h264", audio_codec="pcm_s24le")
    other = MediaInfo(**{**net.__dict__, "path": r"\\nas\arquivo morto\A001.MOV"})
    M.note_read(net, 1_000_000 * 120, 3600, 0.0, 10.0)          # este tipo: 1 MB por segundo de mídia
    stats = tmp_path / "leitura-medida.json"
    M.load_read_stats(stats)
    try:
        M.set_background(True, speed="normal")
        assert M.background_limit(net) == (40e6, False)
        full = M.background_rate(net)                             # 36x
        # andou a 35x de 36x pedidos: a origem acompanha, nada muda
        assert M.note_pace(net, full, 35.0, 1e6) is False and M.PACE == {}
        # andou a 8x de 36x: o servidor só entrega 8 MB/s neste tipo de leitura
        assert M.note_pace(net, full, 8.0, 1e6) is True
        assert M.PACE["//nas/job"]["ceil"] == pytest.approx(8e6)
        assert M.background_limit(net) == (pytest.approx(4e6), True)           # metade
        assert M.background_rate(net) == pytest.approx(4e6 / 1.1e6)
        assert M.background_limit(other) == (40e6, False)                      # outro compartilhamento
        # mesmo no ritmo reduzido a origem não acompanha (o Premiere está lendo): cai de novo
        assert M.note_pace(net, M.background_rate(net), 2.0, 1e6) is True
        assert M.background_limit(net) == (pytest.approx(1e6), True)
        M.set_background(True, speed="light")                                  # leve: fatia menor
        assert M.background_limit(net) == (pytest.approx(0.6e6), True)
        # arquivo curto demais para medir, ou velocidade pedida já mínima: não conclui nada
        M.PACE.clear()
        short = MediaInfo(**{**net.__dict__, "duration": 2.0})
        assert M.note_pace(short, 36.0, 8.0, 1e6) is False                     # 0,25 s de leitura
        assert M.note_pace(net, 1.2, 0.5, 1e6) is False
        # guardado para a próxima vez que o painel retomar a escuta...
        M.set_background(True, speed="normal")
        assert M.note_pace(net, full, 8.0, 1e6) is True
        saved = json.loads(stats.read_text(encoding="utf-8"))["pace"]
        assert saved["//nas/job"]["ceil"] == pytest.approx(8e6)
        monkeypatch.setattr(M, "PACE", {})
        M.load_read_stats(stats)
        assert M.background_limit(net) == (pytest.approx(4e6), True)
        # ...mas vale por pouco tempo: depois mede de novo no limite normal
        M.PACE["//nas/job"]["t"] -= M.PACE_TTL + 1
        assert M.background_limit(net) == (40e6, False)
        saved["//nas/job"]["t"] -= M.PACE_TTL + 1
        stats.write_text(json.dumps({"types": {}, "pace": saved}), encoding="utf-8")
        monkeypatch.setattr(M, "PACE", {})
        M.load_read_stats(stats)
        assert M.PACE == {}
    finally:
        M.set_background(False)


def _slow_ffmpeg(tmp_path, readrate):
    """Um "ffmpeg" que entrega o arquivo devagar (como um servidor no limite) e anota cada
    extração que fez. A cópia local do modo contínuo (.orig.part) é lida na velocidade normal."""
    real = M.require_ffmpeg()
    log = tmp_path / "ffmpeg-chamadas.txt"
    fake = tmp_path / "ffmpeg-lento"
    fake.write_text(f"""#!{sys.executable}
import os, sys
args = sys.argv[1:]
if "-i" in args and "-progress" in args and not args[args.index("-i") + 1].endswith(".orig.part"):
    i = args.index("-i")
    args[i:i] = ["-readrate", "{readrate}"]
    with open({str(log)!r}, "a") as f:
        f.write(" ".join(a for a in args if "arealtime" in a) + "\\n")
os.execv({real!r}, [{real!r}, *args])
""", encoding="utf-8")
    fake.chmod(0o755)
    return fake, log


def _tone(path, seconds, seed):
    import wave
    rng = np.random.default_rng(seed)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(48000)
        w.writeframes((rng.standard_normal(48000 * seconds) * 3000).astype("<i2").tobytes())


@pytest.mark.skipif(os.name == "nt", reason="usa um script no lugar do ffmpeg")
def test_ritmo_reduzido_de_ponta_a_ponta(tmp_path):
    """Com a origem entregando só 3x o tempo real (pedidos 30x), o segundo arquivo já é
    ouvido em ritmo reduzido, o painel é avisado e a medida fica guardada."""
    fake, log = _slow_ffmpeg(tmp_path, 3)
    a, b = tmp_path / "A.wav", tmp_path / "B.wav"
    _tone(a, 9, 1)
    _tone(b, 9, 2)
    env = dict(os.environ, TMPDIR=str(tmp_path), TEMP=str(tmp_path), TMP=str(tmp_path),
               MEGASINC_BG_BYTES=str(30 * 96_000), MEGASINC_FFMPEG=str(fake))
    r = subprocess.run([sys.executable, "-m", "megasinc", "prepare", "--machine", "--background", str(a), str(b)],
                       cwd=ROOT, capture_output=True, text=True, timeout=300, env=env)
    assert r.returncode == 0, r.stderr
    events = [json.loads(ln) for ln in r.stdout.strip().splitlines()]
    assert events[-1]["prepared"] == 2 and not events[-1]["failed"]
    first, second = [e for e in events if e.get("read_bytes")]
    assert "paced" not in first and second["paced"] is True
    speeds = [float(re.search(r"arealtime=speed=([0-9.]+)", ln).group(1)) for ln in log.read_text().splitlines()]
    assert len(speeds) == 2 and speeds[0] == pytest.approx(30, rel=0.1)
    assert speeds[1] == pytest.approx(1.5, rel=0.25), speeds           # metade dos 3x que a origem entrega
    pace = json.loads((tmp_path / "mega_sinc_cache" / "leitura-medida.json").read_text(encoding="utf-8"))["pace"]
    assert list(pace.values())[0]["ceil"] == pytest.approx(3 * 96_000, rel=0.25)


@pytest.mark.skipif(os.name == "nt", reason="usa um script no lugar do ffmpeg")
def test_arquivo_longo_recomeca_no_ritmo_reduzido(tmp_path, monkeypatch):
    """Arquivo longo com a origem no limite: não fica o arquivo inteiro forçando o servidor —
    depois de alguns segundos recomeça no ritmo reduzido (uma vez só)."""
    from collections import deque
    # origem a 4x (o -readrate do ffmpeg novo desaba acima de ~5x; 4x vale nas duas versões)
    fake, log = _slow_ffmpeg(tmp_path, 4)
    wav = tmp_path / "longo.wav"
    _tone(wav, 24, 3)
    monkeypatch.setenv("MEGASINC_FFMPEG", str(fake))
    monkeypatch.setattr(M, "_tool_cache", {})
    monkeypatch.setattr(M, "READ_STATS", {})
    monkeypatch.setattr(M, "PACE", {})
    monkeypatch.setattr(M, "READ_LOG", deque(maxlen=16))
    monkeypatch.setattr(M, "_read_stats_file", None)
    monkeypatch.setattr(M, "REPACE_AFTER", 1.5)
    info = M.probe(str(wav))
    M.set_background(True, bytes_per_s=30 * 96_000)
    try:
        t0 = time.time()
        n = M.extract_pcm(info, tmp_path / "longo.pcm")
        took = time.time() - t0
    finally:
        M.set_background(False)
    assert n == pytest.approx(24 * M.ANALYSIS_SR, rel=0.01)                # áudio completo
    speeds = [float(re.search(r"arealtime=speed=([0-9.]+)", ln).group(1)) for ln in log.read_text().splitlines()]
    assert len(speeds) == 2 and speeds[0] == pytest.approx(30, rel=0.1)    # recomeçou uma vez
    assert speeds[1] == pytest.approx(2.0, rel=0.3), speeds                # metade dos 4x entregues
    assert M.READ_LOG[-1]["paced"] is True
    assert took > 24 / 4                                                   # mais devagar que no limite da origem
    assert not list(tmp_path.glob("*.part"))                               # sem resto do primeiro ffmpeg


@pytest.mark.skipif(os.name == "nt", reason="usa um script no lugar do ffmpeg")
def test_ffmpeg_sem_o_filtro_de_limite(tmp_path, monkeypatch):
    """ffmpeg sem o filtro de limite (versão estranha): a escuta continua, só que sem limite."""
    from collections import deque
    real = M.require_ffmpeg()
    fake = tmp_path / "ffmpeg-sem-filtro"
    fake.write_text(f"""#!{sys.executable}
import os, sys
if any("arealtime" in a for a in sys.argv[1:]):
    sys.stderr.write("[AVFilterGraph @ 0x1] No such filter: 'arealtime'\\n")
    sys.stderr.write("Error opening output files: Filter not found\\n")
    sys.exit(1)
os.execv({real!r}, [{real!r}, *sys.argv[1:]])
""", encoding="utf-8")
    fake.chmod(0o755)
    wav = tmp_path / "curto.wav"
    _tone(wav, 6, 4)
    monkeypatch.setenv("MEGASINC_FFMPEG", str(fake))
    monkeypatch.setattr(M, "_tool_cache", {})
    monkeypatch.setattr(M, "READ_STATS", {})
    monkeypatch.setattr(M, "PACE", {})
    monkeypatch.setattr(M, "READ_LOG", deque(maxlen=16))
    monkeypatch.setattr(M, "_read_stats_file", None)
    info = M.probe(str(wav))
    M.set_background(True, bytes_per_s=30 * 96_000)
    try:
        assert M._limiter(info)[0]
        n = M.extract_pcm(info, tmp_path / "curto.pcm")
        assert n == pytest.approx(6 * M.ANALYSIS_SR, rel=0.01)
        assert M.BACKGROUND["limiter_ok"] is False and M._limiter(info) == (None, 0.0)
    finally:
        M.set_background(False)
        M.BACKGROUND["limiter_ok"] = True


def test_leitura_somada_com_dois_arquivos(monkeypatch):
    """Modo Rápida ouve dois arquivos ao mesmo tempo: o ritmo informado ao painel soma os
    dois (e registrar leituras de várias threads de uma vez não quebra nada)."""
    import threading
    from collections import deque
    monkeypatch.setattr(M, "READ_STATS", {})
    monkeypatch.setattr(M, "READ_LOG", deque(maxlen=16))
    monkeypatch.setattr(M, "_read_stats_file", None)
    a = MediaInfo(path="/x/a.mov", duration=60.0, has_audio=True)
    b = MediaInfo(path="/x/b.mov", duration=60.0, has_audio=True)
    # quantas extrações rodaram ao mesmo tempo, em média, durante cada uma
    monkeypatch.setattr(M, "_active", {"n": 0, "t": 0.0, "area": 0.0})
    a0 = M._reads_tick(+1, now=10.0)                      # A começa
    b0 = M._reads_tick(+1, now=10.0)                      # B começa junto
    a1 = M._reads_tick(-1, now=11.0)                      # A termina: sempre acompanhada
    c0 = M._reads_tick(+1, now=11.0)                      # C começa
    b1 = M._reads_tick(-1, now=12.0)                      # B termina: sempre acompanhada
    c1 = M._reads_tick(-1, now=14.0)                      # C: 1 s acompanhada + 2 s sozinha
    assert (a1 - a0) / 1.0 == pytest.approx(2.0) and (b1 - b0) / 2.0 == pytest.approx(2.0)
    assert (c1 - c0) / 3.0 == pytest.approx(4 / 3)

    M.note_read(a, 50_000_000, 10, 10.0, 11.0, parallel=2.0)      # 50 MB em 1 s
    M.note_read(b, 50_000_000, 10, 10.0, 11.0, parallel=2.0)      # ao mesmo tempo
    rate, network = M.recent_read_rate()
    assert rate == pytest.approx(100e6) and network is False
    assert M.reading_text() == "lendo 100,0 MB/s"
    M.note_read(a, 30_000_000, 10, 12.0, 13.0)                    # depois, sozinho
    assert M.recent_read_rate(last=1)[0] == pytest.approx(30e6)
    # o intervalo parado (11 s a 12 s) não conta: 130 MB em 2 s de leitura
    assert M.recent_read_rate()[0] == pytest.approx(130e6 / 2.0)

    errors = []

    def many(k):
        try:
            for i in range(200):
                info = MediaInfo(path=f"/x/{k}_{i}.mov", duration=60.0, has_audio=True,
                                 audio_codec=f"c{k}{i % 40}")
                M.note_read(info, 1_000_000 + i, 1, float(i), float(i) + 0.5)
                M.recent_read_rate()
                M.read_bytes_per_s(info)
        except Exception as e:      # noqa: BLE001
            errors.append(e)
    threads = [threading.Thread(target=many, args=(k,)) for k in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert len(M.READ_STATS) == 161            # 4 x 40 tipos + o tipo de a/b


def test_sincronizar_mostra_a_leitura(media, tmp_path):
    """Ao sincronizar, o progresso da análise mostra a velocidade real de leitura — e ela
    passa a ajustar o limite da escuta em segundo plano das próximas vezes."""
    msgs = []
    p = Project()
    p.add_paths([str(media)])
    cache = tmp_path / "cache"
    rep = SyncEngine(p, SyncOptions(cache_dir=cache, timeline_clock="reference"),
                     progress=lambda f, m: msgs.append(m)).run()
    assert rep.synced == 5 and rep.errors == 0
    reading = [m for m in msgs if "lendo" in m]
    assert reading and all(re.search(r"Analisando áudio: .+ · lendo \d+,\d MB/s$", m) for m in reading), reading[:3]
    stats = json.loads((cache / "leitura-medida.json").read_text(encoding="utf-8"))["types"]
    assert stats and all(v["per_s"] > 0 for v in stats.values())
    # tudo já analisado: nada é lido de novo, nenhuma velocidade aparece
    msgs.clear()
    p2 = Project()
    p2.add_paths([str(media)])
    SyncEngine(p2, SyncOptions(cache_dir=cache, timeline_clock="reference"),
               progress=lambda f, m: msgs.append(m)).run()
    assert not [m for m in msgs if "lendo" in m]


def test_metadados_guardados(media, tmp_path, monkeypatch):
    """O ffprobe só roda uma vez por arquivo: depois os metadados vêm do cache."""
    from megasinc import prepare as P
    f = str(sorted((media / "camA").iterdir())[0])
    a = P.probe_cached(f, tmp_path)
    assert list(tmp_path.glob("*.info.json"))

    def boom(_p):
        raise AssertionError("não deveria abrir o arquivo de novo")
    monkeypatch.setattr(P, "probe", boom)
    b = P.probe_cached(f, tmp_path)
    assert (b.duration, b.fps, b.audio_channels, b.timecode, b.format_name, b.audio_bitrate) == \
        (a.duration, a.fps, a.audio_channels, a.timecode, a.format_name, a.audio_bitrate)
    assert b.path == f
    monkeypatch.undo()
    with pytest.raises(M.FFmpegError):                      # arquivo que não existe: erro normal
        P.probe_cached(str(tmp_path / "sumiu.mov"), tmp_path)
    os.utime(f, (1_700_000_000, 1_700_000_000))             # arquivo mudou: lê de novo
    assert len(list(tmp_path.glob("*.info.json"))) == 1
    P.probe_cached(f, tmp_path)
    assert len(list(tmp_path.glob("*.info.json"))) == 2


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


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="permissões POSIX de usuário comum")
def test_painel_sem_permissao_explica_o_que_fazer(tmp_path, monkeypatch):
    """Pasta de extensões da Adobe sem permissão de escrita: erro claro, não um traceback."""
    from megasinc import panel_install as PI
    root = tmp_path / "extensions"
    root.mkdir()
    root.chmod(0o500)
    monkeypatch.setattr(PI.sys, "platform", "darwin")
    try:
        with pytest.raises(PI.PanelInstallError) as e:
            PI.install_panel(root, debug_mode=False)
    finally:
        root.chmod(0o700)
    assert "Sem permissão" in str(e.value) and "chown" in str(e.value)


def test_painel_sem_modo_de_extensoes_avisa(tmp_path, monkeypatch):
    """Se não der para ligar o PlayerDebugMode, o Premiere não mostraria o painel: avisa."""
    from megasinc import panel_install as PI
    monkeypatch.setattr(PI.sys, "platform", "darwin")
    monkeypatch.setattr(PI, "enable_debug_mode", lambda: [])
    with pytest.raises(PI.PanelInstallError) as e:
        PI.install_panel(tmp_path)
    assert "PlayerDebugMode" in str(e.value) and "defaults write" in str(e.value)
    assert (tmp_path / PI.BUNDLE_ID / "CSXS" / "manifest.xml").is_file()      # arquivos copiados


# ------------------------------------------------------------------ leitura contínua (servidor lento com saltos)
def _video_clip(path, seconds=20):
    subprocess.run([M.require_ffmpeg(), "-v", "error", "-f", "lavfi", "-i", f"testsrc=size=320x180:rate=25:d={seconds}",
                    "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", "-shortest",
                    "-c:v", "mpeg4", "-q:v", "2", "-c:a", "pcm_s16le", "-ac", "2", "-y", str(path)], check=True)
    return M.probe(str(path))


@pytest.fixture
def modos(monkeypatch, tmp_path):
    from collections import deque
    monkeypatch.setattr(M, "READ_STATS", {})
    monkeypatch.setattr(M, "PACE", {})
    monkeypatch.setattr(M, "ROOT_MODES", {})
    monkeypatch.setattr(M, "READ_LOG", deque(maxlen=16))
    monkeypatch.setattr(M, "_read_stats_file", None)
    monkeypatch.delenv("MEGASINC_READ_MODE", raising=False)
    M.load_read_stats(tmp_path / "leitura-medida.json")
    return tmp_path


def test_escolhe_o_jeito_de_ler_pelo_que_mediu(modos, monkeypatch):
    """Servidor que sofre com leituras pequenas e espalhadas (HD mecânico): lê o arquivo
    inteiro em sequência. Disco local, MTS e servidor rápido: continua lendo com saltos."""
    mov = MediaInfo(path=r"\\nas\job\CAM 01\P1159530.MOV", duration=120.0, has_video=True, has_audio=True,
                    audio_channels=4, format_name="mov,mp4,m4a,3gp,3g2,mj2", video_codec="h264")
    local = MediaInfo(**{**mov.__dict__, "path": "/tmp/P1159530.MOV"})
    mts = MediaInfo(**{**mov.__dict__, "path": r"\\nas\job\00001.MTS", "format_name": "mpegts"})
    other = MediaInfo(**{**mov.__dict__, "path": r"\\ssd\job\A001.MOV"})
    assert M.read_mode(mov) == "seek"                                 # ainda sem medida
    M.note_mode(mov, "seek", 2.0, 3.5e6)                              # 3,5 MB/s com saltos
    assert M.read_mode(mov) == "seq" and M.read_mode(other) == "seek"
    assert M.read_mode(local) == "seek" and M.read_mode(mts) == "seek"
    M.note_mode(mov, "seq", 13.0, 88e6)
    assert M.read_mode(mov) == "seq"
    M.note_mode(other, "seek", 40.0, 60e6)                            # servidor rápido: fica como está
    assert M.read_mode(other) == "seek"
    # contínua pior que saltos (medido): volta para saltos
    M.note_mode(other, "seq", 10.0, 100e6)
    assert M.read_mode(other) == "seek"
    # guardado para a próxima vez, e vale por 14 dias
    monkeypatch.setattr(M, "ROOT_MODES", {})
    M.load_read_stats(modos / "leitura-medida.json")
    assert M.read_mode(mov) == "seq"
    M.ROOT_MODES["//nas/job"]["t"] -= M.MODES_TTL + 1
    assert M.read_mode(mov) == "seek"
    monkeypatch.setenv("MEGASINC_READ_MODE", "seq")
    assert M.read_mode(local) == "seq"


def test_leitura_continua_da_o_mesmo_audio(modos, monkeypatch):
    clip = _video_clip(modos / "CAM.MOV")
    a = M.extract_pcm(clip, modos / "a.pcm")
    monkeypatch.setenv("MEGASINC_READ_MODE", "seq")
    prog = []
    b = M.extract_pcm(clip, modos / "b.pcm", progress=prog.append)
    assert a == b and (modos / "a.pcm").read_bytes() == (modos / "b.pcm").read_bytes()
    assert M.READ_LOG[-1]["mode"] == "seq" and M.READ_LOG[-1]["bytes"] == os.path.getsize(clip.path)
    assert prog and prog[-1] == pytest.approx(1.0, abs=0.02) and all(x <= y + 1e-9 for x, y in zip(prog, prog[1:]))
    assert not list(modos.glob("*.part"))                             # cópia apagada
    # sem espaço no disco local: lê com saltos, sem erro
    monkeypatch.setattr(M.shutil, "disk_usage", lambda p: type("U", (), {"free": 10})())
    assert M.extract_pcm(clip, modos / "c.pcm") == a and M.READ_LOG[-1]["mode"] == "seek"


def test_leitura_continua_cancelada_nao_deixa_copia(modos, monkeypatch):
    import threading
    clip = _video_clip(modos / "CAM.MOV")
    monkeypatch.setenv("MEGASINC_READ_MODE", "seq")
    monkeypatch.setattr(M, "SEQ_BLOCK", 4096)
    cancel = threading.Event()
    with pytest.raises(M.Cancelled):
        M.extract_pcm(clip, modos / "x.pcm", cancel=cancel, progress=lambda f: f > 0.2 and cancel.set())
    assert not list(modos.glob("*.part")) and not (modos / "x.pcm").exists()


@pytest.mark.skipif(os.name == "nt", reason="usa um script no lugar do ffmpeg")
def test_troca_para_leitura_continua_no_meio(modos, monkeypatch):
    """1ª vez num servidor e a leitura com saltos está lenta: em poucos segundos recomeça
    lendo o arquivo inteiro em sequência, e lembra disso para os próximos."""
    clip = _video_clip(modos / "CAM.MOV", seconds=40)
    fake, log = _slow_ffmpeg(modos, 4)                    # "servidor" entregando 4x o tempo real
    monkeypatch.setenv("MEGASINC_FFMPEG", str(fake))
    monkeypatch.setattr(M, "_tool_cache", {})
    monkeypatch.setattr(M, "is_network_path", lambda p: True)
    monkeypatch.setattr(M, "SEEK_PROBE_S", 1.0)
    monkeypatch.setattr(M, "SEQ_SLOW_SEEK", 1e12)          # qualquer leitura com saltos é "lenta" aqui
    n = M.extract_pcm(clip, modos / "t.pcm")
    assert n == pytest.approx(40 * M.ANALYSIS_SR, rel=0.01)
    assert M.READ_LOG[-1]["mode"] == "seq"
    m = M.ROOT_MODES[M.storage_root(clip.path)]
    assert "seek" in m and "seq" in m and M.read_mode(clip) == "seq"
    assert not list(modos.glob("*.part"))
    assert json.loads((modos / "leitura-medida.json").read_text(encoding="utf-8"))["modes"]
