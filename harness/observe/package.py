"""Create a native release archive from the current checkout. No registry or signing step."""
import hashlib
import platform
import subprocess
import tempfile
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parent
target = root.parent / "target"
binary = "openworker-observe" + (".exe" if platform.system() == "Windows" else "")
subprocess.run(
    ["cargo", "build", "--locked", "--release", "--target-dir", str(target), "-p", "openworker-observe"],
    cwd=root.parent, check=True,
)
exe = target / "release" / binary
version = subprocess.check_output([exe, "--version"], text=True).split()[1]
name = f"openworker-observe-{version}-{platform.system().lower()}-{platform.machine().lower()}"
archive = target / (name + ".zip")
with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
    for src in [exe, root / "README.md", root.parent.parent / "LICENSE", root / "ui" / "Inter-OFL.txt"]:
        z.write(src, name + "/" + src.name)
with tempfile.TemporaryDirectory() as folder:
    with zipfile.ZipFile(archive) as z:
        z.extractall(folder)
    packaged = Path(folder) / name / binary
    packaged.chmod(0o755)
    subprocess.run([packaged, "--version"], cwd=folder, check=True)
checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
archive.with_suffix(".zip.sha256").write_text(f"{checksum}  {archive.name}\n")
print(archive)
