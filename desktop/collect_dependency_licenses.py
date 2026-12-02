"""Copy third-party notices from the packages installed for the desktop build."""

import argparse
import json
import re
import shutil
import sys
from importlib.metadata import distribution
from pathlib import Path

from packaging.requirements import Requirement


NOTICE_NAME = re.compile(r"(?:licen[cs]es?|notices?|copying|copyright(?:notice)?)(?:$|[._-])", re.I)


def copy_notices(files: list[tuple[Path, Path]], destination: Path) -> None:
    if not files:
        raise RuntimeError(f"No license or notice files found for {destination.name}")
    for source, relative in files:
        output = destination / relative
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, output)


def read_manifest(root: Path) -> dict:
    return json.loads((root / "package.json").read_text(encoding="utf-8"))


def collect_frontend(frontend: Path, destination: Path) -> None:
    # pnpm puts dependency links alongside each package in its virtual store.
    pending = [(frontend, name) for name in read_manifest(frontend)["dependencies"]]
    visited = set()
    while pending:
        owner, name = pending.pop()
        package_root = next(
            (path / "node_modules" / name for path in (owner, *owner.parents)
             if path.is_relative_to(frontend) and (path / "node_modules" / name / "package.json").is_file()),
            None,
        )
        if package_root is None:
            raise RuntimeError(f"Installed frontend dependency not found: {name}")
        package_root = package_root.resolve()
        if package_root in visited:
            continue
        visited.add(package_root)

        package = read_manifest(package_root)
        package_destination = destination / f"{package['name']}@{package['version']}"
        notices = [file for file in package_root.iterdir() if file.is_file() and NOTICE_NAME.match(file.name)]
        notices.extend(file for file in (package_root / "licenses").rglob("*") if file.is_file())
        copy_notices([(file, file.relative_to(package_root)) for file in notices], package_destination)
        pending.extend((package_root, dependency) for dependency in package.get("dependencies", {}))


def collect_python_package(name: str, destination: Path) -> None:
    package = distribution(name)
    files = []
    for file in package.files or ():
        relative = Path(file)
        parts = relative.parts
        if parts[0].endswith(".dist-info") and parts[1:2] == ("licenses",):
            relative = Path(*parts[2:])
        elif not NOTICE_NAME.match(relative.name):
            continue
        files.append((package.locate_file(file), relative))
    copy_notices(files, destination / f"{name}-{package.version}")


def collect_python(requirements: Path, destination: Path) -> None:
    for line in requirements.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith(("#", "--")):
            continue
        requirement = Requirement(line.removesuffix("\\").strip())
        if requirement.marker is None or requirement.marker.evaluate():
            collect_python_package(requirement.name, destination)

    # PyInstaller supplies the executable bootloader; its build hooks also collect setuptools code.
    for name in ("pyinstaller", "setuptools"):
        collect_python_package(name, destination)

    runtime = Path(sys.base_prefix)
    notices = [file for file in runtime.iterdir() if file.is_file() and NOTICE_NAME.match(file.name)]
    copy_notices(
        [(file, Path(file.name)) for file in notices],
        destination / f"cpython-{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("frontend", type=Path)
    parser.add_argument("requirements", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()

    collect_frontend(args.frontend.resolve(), args.destination / "frontend")
    collect_python(args.requirements, args.destination / "python")


if __name__ == "__main__":
    main()
