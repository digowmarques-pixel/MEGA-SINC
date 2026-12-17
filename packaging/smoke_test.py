"""Teste do executável gerado, no sistema real (roda no GitHub Actions em Windows e Mac).

Confere o que não dá para testar em Linux:
  1. sincronização de ponta a ponta com o executável e o ffmpeg embutidos;
  2. análise em segundo plano (prioridade baixa, leitura limitada e medida, modo rápido);
  3. o motor encerrado no meio da análise — como o painel do Premiere faz ao cancelar ou
     pausar — leva o ffmpeg junto, e a sincronização seguinte do mesmo arquivo funciona
     (sem "arquivo em uso");
  4. versão e atualização do painel pela linha de comando.

Uso:  python packaging/smoke_test.py <executável> [args iniciais...]
      ex.: python packaging/smoke_test.py dist\\MegaSinc\\megasinc-cli.exe
           python packaging/smoke_test.py python -m megasinc
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

import numpy as np

CMD = sys.argv[1:]
WIN = os.name == "nt"
ROOT = Path(tempfile.mkdtemp(prefix="megasinc-smoke-"))
MARK = "megasinc_longo_teste"
ENV = dict(os.environ, TMPDIR=str(ROOT), TEMP=str(ROOT), TMP=str(ROOT),
           MEGASINC_BG_BYTES="1000000")      # segundo plano bem lento: dá tempo de encerrar


def say(msg: str) -> None:
    print(msg, flush=True)


def write_wav(path: Path, x: np.ndarray, sr: int = 48000) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())


def bursts(seconds: float, seed: int, sr: int = 48000) -> np.ndarray:
    """Ruído em rajadas (parecido com fala/palmas): bom para a correlação."""
    rng = np.random.default_rng(seed)
    n = int(seconds * sr)
    x = rng.standard_normal(n).astype(np.float32) * 0.02
    t = 0.0
    while t < seconds:
        d = rng.uniform(0.05, 0.4)
        i0, i1 = int(t * sr), min(n, int((t + d) * sr))
        x[i0:i1] += rng.standard_normal(i1 - i0).astype(np.float32) * rng.uniform(0.1, 0.5)
        t += d + rng.uniform(0.05, 0.8)
    return x


def run(args: list[str], timeout: float = 600, env: dict | None = None) -> tuple[int, str, str]:
    r = subprocess.run(CMD + args, capture_output=True, text=True, timeout=timeout, env=env or ENV,
                       encoding="utf-8", errors="replace")
    return r.returncode, r.stdout, r.stderr


def events_of(stdout: str) -> list[dict]:
    out = []
    for ln in stdout.strip().splitlines():
        try:
            out.append(json.loads(ln))
        except ValueError:
            pass
    return out


def result_of(stdout: str) -> dict:
    for ln in reversed(stdout.strip().splitlines()):
        try:
            ev = json.loads(ln)
        except ValueError:
            continue
        if ev.get("type") == "result":
            return ev
    raise AssertionError("o motor não devolveu resultado:\n" + stdout[-2000:])


def ffmpeg_pids() -> list[int]:
    if WIN:
        ps = ("Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'ffmpeg*' -and "
              "$_.CommandLine -like '*" + MARK + "*' } | ForEach-Object { $_.ProcessId }")
        out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True,
                             text=True, timeout=180).stdout
    else:
        out = subprocess.run(["pgrep", "-f", "ffmpeg.*" + MARK], capture_output=True, text=True).stdout
    return [int(x) for x in out.split() if x.strip().isdigit()]


def kill_scenario(long_wav: Path, how: str) -> None:
    proc = subprocess.Popen(CMD + ["prepare", "--machine", "--background", str(long_wav)], env=ENV,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        t0 = time.time()
        while not ffmpeg_pids():
            assert proc.poll() is None, "a análise terminou antes de dar tempo de encerrar"
            assert time.time() - t0 < 120, "o ffmpeg não começou"
            time.sleep(0.3)
        if WIN:
            cmd = ["taskkill", "/pid", str(proc.pid), "/F"] + (["/T"] if how == "arvore" else [])
            subprocess.run(cmd, capture_output=True, timeout=60)
        else:
            proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=60)
        t0 = time.time()
        while ffmpeg_pids():
            assert time.time() - t0 < 30, f"[{how}] o ffmpeg continuou rodando depois de o motor ser encerrado"
            time.sleep(0.5)
    finally:
        if proc.poll() is None:
            proc.kill()
        for pid in ffmpeg_pids():
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
    say(f"ok: motor encerrado ({how}) -> nenhum ffmpeg sobrando")


def extensions_dir() -> Path:
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Adobe" / "CEP" / "extensions"
    if WIN:
        return Path(os.environ["APPDATA"]) / "Adobe" / "CEP" / "extensions"
    return Path.home() / ".config" / "Adobe" / "CEP" / "extensions"


def install_check(version: str) -> None:
    """Instala o painel com o executável e confere arquivo por arquivo contra o painel do
    repositório, além do modo de extensões não assinadas (PlayerDebugMode)."""
    src = Path(__file__).resolve().parent.parent / "premiere-panel"
    dest = extensions_dir() / "com.megasinc.premiere"
    if ".app/" in CMD[0]:                     # como o painel está dentro do app do Mac
        contents = Path(CMD[0].split(".app/")[0] + ".app") / "Contents"
        for sub in ("Frameworks", "Resources"):
            p = contents / sub / "premiere-panel"
            say(f"   {sub}/premiere-panel: " + ("link -> " + os.readlink(p) if p.is_symlink() else
                                                  "pasta" if p.is_dir() else "não existe"))
    code, out, err = run(["install-panel", "--machine"])
    assert code == 0, f"install-panel falhou ({code}):\n{out[-1500:]}\n{err[-1500:]}"
    res = result_of(out)
    say(f"   painel instalado em: {res.get('dest')}")
    assert Path(res["dest"]) == dest, (res["dest"], dest)
    expected = sorted(str(f.relative_to(src)) for f in src.rglob("*")
                      if f.is_file() and f.name not in (".debug", ".DS_Store"))
    got = sorted(str(f.relative_to(dest)) for f in dest.rglob("*") if f.is_file())
    missing = [f for f in expected if f not in got]
    assert not missing, f"faltam arquivos no painel instalado: {missing}\ninstalados: {got}"
    for rel in expected:
        a, b = (src / rel).read_bytes(), (dest / rel).read_bytes()
        assert a.replace(b"\r\n", b"\n") == b.replace(b"\r\n", b"\n"), f"arquivo diferente: {rel}"
    assert f'ExtensionBundleVersion="{version}"' in (dest / "CSXS" / "manifest.xml").read_text("utf-8")
    if sys.platform == "darwin":
        bad = []
        for v in range(9, 17):
            r = subprocess.run(["/usr/bin/defaults", "read", f"com.adobe.CSXS.{v}", "PlayerDebugMode"],
                               capture_output=True, text=True)
            if r.stdout.strip() != "1":
                bad.append((v, r.stdout.strip(), r.stderr.strip()[-200:]))
        assert not bad, f"PlayerDebugMode não ficou ligado: {bad}"
    elif WIN:
        import winreg  # type: ignore
        for v in range(9, 17):
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"Software\Adobe\CSXS.{v}") as k:
                assert winreg.QueryValueEx(k, "PlayerDebugMode")[0] == "1", v
    # de novo por cima (o caso "atualizar com o painel já instalado") e a remoção
    code, out, err = run(["install-panel", "--machine"])
    assert code == 0, err[-1500:]
    code, out, err = run(["install-panel", "--uninstall"])
    assert code == 0 and not dest.exists(), (out, err)
    say(f"ok: painel instalado de verdade ({len(expected)} arquivos conferidos, modo de extensões ligado) e removido")


def main() -> int:
    say("comando: " + " ".join(CMD))
    code, out, _ = run(["--version"])
    assert code == 0 and out.strip()[:1].isdigit(), "versão: " + out
    version = out.strip()
    say("ok: versão " + version)

    # 1) sincronização de ponta a ponta: a câmera começa 10 s depois do gravador
    master = bursts(70, 1)
    write_wav(ROOT / "job" / "gravador" / "REC_0001.wav", master)
    cam = master[10 * 48000: 55 * 48000] * 0.5 + bursts(45, 2)[: 45 * 48000] * 0.02
    write_wav(ROOT / "job" / "camera" / "CAMA_0001.wav", cam)
    code, out, err = run(["sync", "--machine", "--no-clock", str(ROOT / "job")])
    res = result_of(out)
    assert res["version"] == version and res["synced"] == 2, (res["synced"], err[-800:])
    pos = {c["name"]: c["position"] for c in res["clips"]}
    off = pos["CAMA_0001.wav"] - pos["REC_0001.wav"]
    assert abs(off - 10.0) < 0.02, f"posição errada: {off}"
    say(f"ok: sincronização de ponta a ponta (câmera a {off:.3f} s do gravador)")

    # 2) análise em segundo plano: arquivo novo (o ffmpeg precisa ler de verdade), e o motor
    #    informa quanto leu — é a medida que ajusta o limite de leitura e aparece no painel
    fresh = ROOT / "escuta" / "ESCUTA_0001.wav"
    write_wav(fresh, bursts(90, 5))
    code, out, err = run(["prepare", "--machine", "--background", str(fresh)])
    res = result_of(out)
    assert code == 0 and res["prepared"] == 1 and not res["failed"], (out[-500:], err[-500:])
    read = [e for e in events_of(out) if e.get("type") == "progress" and e.get("read_bytes")]
    size = fresh.stat().st_size
    assert read, "o motor não informou a leitura (o ffmpeg embutido não deu a estatística?):\n" + out[-800:]
    assert 0.5 * size <= read[-1]["read_bytes"] <= 1.2 * size, (read[-1], size)
    assert read[-1]["read_rate"] > 0 and read[-1]["network"] is False, read[-1]
    # limite de 1 MB/s (MEGASINC_BG_BYTES): a leitura medida fica perto dele — nem acima,
    # nem muito abaixo. Com o ffmpeg novo, o limite antigo (-readrate) caía para ~0,15 MB/s
    # (quase tempo real) e a escuta em segundo plano levava dezenas de minutos.
    assert read[-1]["read_rate"] < 1.6e6, read[-1]
    assert read[-1]["read_rate"] > 0.5e6, ("a escuta em segundo plano está muito abaixo do limite", read[-1])
    stats = ROOT / "mega_sinc_cache" / "leitura-medida.json"
    assert stats.is_file() and json.loads(stats.read_text(encoding="utf-8")), "medida de leitura não foi guardada"
    say(f"ok: análise em segundo plano (leu {read[-1]['read_bytes'] / 1e6:.1f} MB a "
        f"{read[-1]['read_rate'] / 1e6:.2f} MB/s, limite de teste 1 MB/s)")

    # 2b) velocidade "rápida": sem limite e dois arquivos ao mesmo tempo
    fast_env = {k: v for k, v in ENV.items() if k != "MEGASINC_BG_BYTES"}
    two = [ROOT / "escuta" / f"RAPIDA_000{i}.wav" for i in (1, 2)]
    for i, f in enumerate(two):
        write_wav(f, bursts(40, 6 + i))
    code, out, err = run(["prepare", "--machine", "--background", "--speed", "fast", *map(str, two)],
                         env=fast_env)
    res = result_of(out)
    assert code == 0 and res["prepared"] == 2 and not res["failed"], (out[-500:], err[-500:])
    read = [e for e in events_of(out) if e.get("type") == "progress" and e.get("read_bytes")]
    assert len(read) == 2 and all(e["read_rate"] > 0 for e in read), out[-800:]
    say(f"ok: escuta rápida, dois arquivos ({read[-1]['read_rate'] / 1e6:.0f} MB/s sem limite)")

    # 2c) leitura contínua (servidor lento com saltos): copia, analisa a cópia e apaga
    seq = ROOT / "escuta" / "CONTINUA_0001.wav"
    write_wav(seq, bursts(30, 9))
    code, out, err = run(["prepare", "--machine", str(seq)], env=dict(ENV, MEGASINC_READ_MODE="seq"))
    res = result_of(out)
    assert code == 0 and res["prepared"] == 1 and not res["failed"], (out[-500:], err[-500:])
    left = list((ROOT / "mega_sinc_cache").glob("*.orig.part"))
    assert not left, f"cópia temporária ficou para trás: {left}"
    say("ok: leitura contínua (cópia local apagada depois)")

    # 3) encerrar no meio: o ffmpeg vai junto e o cache continua utilizável
    long_wav = ROOT / "longo" / (MARK + ".wav")
    rng = np.random.default_rng(3)
    long_wav.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(long_wav), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(48000)
        for _ in range(10):                                   # 10 min; a ~10x leva ~1 min
            w.writeframes((rng.standard_normal(48000 * 60) * 3000).astype("<i2").tobytes())
    kill_scenario(long_wav, "arvore")          # como o painel faz (taskkill /T no Windows, SIGTERM no Mac)
    if WIN:
        kill_scenario(long_wav, "so o motor")  # só o processo do motor: o Job Object leva o ffmpeg
    lst = ROOT / "lista.txt"
    lst.write_text(str(long_wav) + "\n" + str(ROOT / "job" / "gravador" / "REC_0001.wav") + "\n",
                   encoding="utf-8")
    code, out, err = run(["sync", "--machine", "--no-clock", "--list", str(lst)])
    res = result_of(out)
    bad = [c for c in res["clips"] if c["status"] == "erro"]
    assert not bad, "erro depois de uma análise interrompida: " + json.dumps(bad, ensure_ascii=False)
    cache = ROOT / "mega_sinc_cache"
    assert any(cache.glob("*.pcm")), "cache vazio"
    say("ok: depois de interromper, o mesmo arquivo é analisado sem erro")

    # 4) painel: consulta de atualização (não instala nada se não houver painel)
    code, out, err = run(["install-panel", "--if-outdated", "--machine"])
    res = result_of(out)
    assert code == 0 and res["version"] == version and "updated" in res, out
    say("ok: consulta de atualização do painel (" + str(res.get("bundled")) + ")")

    # 5) painel: instalação de verdade, como o menu Ajuda › Instalar painel do Premiere faz
    install_check(version)
    say("TUDO CERTO")
    return 0


if __name__ == "__main__":
    sys.exit(main())
