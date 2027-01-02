#!/usr/bin/env python3
"""Backup CF Monitor history.db + config collector/history server.

- Online backup SQLite (Connection.backup) — konsisten walau service jalan,
  termasuk isi WAL.
- Hasil di-gzip, checksum sha256 di file .sha256, chmod 600, rename atomik.
- Config (termasuk secret) di-tar.gz chmod 600 — perlakukan seperti secret.
- Rotasi: simpan KEEP generasi terbaru per jenis.
- Tujuan default ~/.cf-probe/backup/ — salinan konsisten ini ikut
  ter-backup oleh backup-to-hdd harian (rsync home -> /mnt/hdd/backup,
  retensi 14 hari), karena rsync file SQLite WAL aktif apa adanya tidak
  konsisten. Timer jalan 02:45, sebelum backup-to-hdd 03:08.

Env: HISTORY_DB, BACKUP_DIR, BACKUP_KEEP.
Mode uji restore: history-backup.py --verify <file.db.gz>
"""
import gzip
import hashlib
import io
import os
import shutil
import sqlite3
import sys
import tarfile
import tempfile
from datetime import datetime
from pathlib import Path

HOME = Path.home()
DB = Path(os.environ.get("HISTORY_DB", HOME / ".cf-probe/history.db"))
DEST = Path(os.environ.get("BACKUP_DIR", HOME / ".cf-probe/backup"))
KEEP = int(os.environ.get("BACKUP_KEEP", "14"))

CONFIG_FILES = [
    ".cf-probe/config.conf",
    ".cf-probe/history.secret",
    ".cf-probe/tuya.key",
    ".cf-probe/tuya-local.json",
    ".cf-probe/tuya-state.json",
    ".cf-probe/extras-collector.py",
    ".cf-probe/history-server.py",
    ".cf-probe/docker-command-agent.py",
    ".cf-probe/run-extras.sh",
    ".cf-probe/run-containers.sh",
    ".cf-probe/run-docker-agent.sh",
]
UNIT_GLOBS = ["cfsm-*.service", "cfsm-*.timer", "history-*.service", "history-*.timer"]


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def counts(db_path: Path) -> dict:
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        tables = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        return {t: con.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
                for t in tables}
    finally:
        con.close()


def integrity_ok(db_path: Path) -> bool:
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        return con.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    finally:
        con.close()


def finalize(tmp: Path, final: Path) -> None:
    os.chmod(tmp, 0o600)
    os.replace(tmp, final)
    digest = sha256_of(final)
    side = final.with_suffix(final.suffix + ".sha256")
    side.write_text(f"{digest}  {final.name}\n")
    os.chmod(side, 0o600)


def backup_db(stamp: str) -> Path:
    final = DEST / f"history-{stamp}.db.gz"
    with tempfile.TemporaryDirectory(dir=DEST) as td:
        raw = Path(td) / "history.db"
        src = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
        dst = sqlite3.connect(raw)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        if not integrity_ok(raw):
            raise SystemExit("integrity_check backup gagal, tidak disimpan")
        print("counts:", counts(raw))
        tmp = Path(td) / "out.gz"
        with open(raw, "rb") as fin, gzip.open(tmp, "wb", compresslevel=6) as fout:
            shutil.copyfileobj(fin, fout, 1 << 20)
        # pindah keluar tempdir sebelum terhapus
        staged = DEST / f".tmp-{final.name}"
        os.replace(tmp, staged)
    finalize(staged, final)
    return final


def backup_config(stamp: str) -> Path:
    final = DEST / f"config-{stamp}.tar.gz"
    staged = DEST / f".tmp-{final.name}"
    with tarfile.open(staged, "w:gz") as tar:
        for rel in CONFIG_FILES:
            p = HOME / rel
            if p.is_file():
                tar.add(p, arcname=rel)
        units = HOME / ".config/systemd/user"
        for pattern in UNIT_GLOBS:
            for p in sorted(units.glob(pattern)):
                tar.add(p, arcname=f".config/systemd/user/{p.name}")
    finalize(staged, final)
    return final


def rotate(prefix: str) -> None:
    files = sorted(DEST.glob(prefix + "*"), key=lambda p: p.name, reverse=True)
    files = [f for f in files if not f.name.endswith(".sha256")]
    for old in files[KEEP:]:
        old.unlink()
        side = old.with_suffix(old.suffix + ".sha256")
        if side.exists():
            side.unlink()
        print("rotasi hapus:", old.name)


def verify(path: Path) -> int:
    side = path.with_suffix(path.suffix + ".sha256")
    if side.exists():
        expected = side.read_text().split()[0]
        actual = sha256_of(path)
        print("sha256:", "OK" if actual == expected else "MISMATCH")
        if actual != expected:
            return 1
    with tempfile.TemporaryDirectory() as td:
        raw = Path(td) / "restore.db"
        with gzip.open(path, "rb") as fin, open(raw, "wb") as fout:
            shutil.copyfileobj(fin, fout, 1 << 20)
        ok = integrity_ok(raw)
        print("integrity_check:", "ok" if ok else "GAGAL")
        print("counts:", counts(raw))
        print("ukuran restore:", raw.stat().st_size, "byte")
        return 0 if ok else 1


def main() -> int:
    if len(sys.argv) == 3 and sys.argv[1] == "--verify":
        return verify(Path(sys.argv[2]))
    if not DB.is_file():
        raise SystemExit(f"DB tidak ada: {DB}")
    mount_root = Path("/mnt/hdd")
    if str(DEST).startswith(str(mount_root)) and not os.path.ismount(mount_root):
        raise SystemExit("/mnt/hdd tidak ter-mount, backup dibatalkan")
    DEST.mkdir(parents=True, exist_ok=True)
    os.chmod(DEST, 0o700)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    for made in (backup_db(stamp), backup_config(stamp)):
        print(f"{made}  {made.stat().st_size} byte")
    rotate("history-")
    rotate("config-")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
