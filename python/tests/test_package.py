"""The package itself: one version, Python 3.9 syntax, no dependencies for REST."""

from __future__ import annotations

import ast
import pathlib
import re
import tarfile
import zipfile

import pytest

import oddsfloor

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = sorted((ROOT / "src" / "oddsfloor").glob("*.py"))
PYPROJECT = (ROOT / "pyproject.toml").read_text(encoding="utf-8")


def test_the_license_sits_next_to_pyproject_and_is_named_there():
    license_file = ROOT / "LICENSE"
    assert license_file.is_file()
    text = license_file.read_text(encoding="utf-8")
    assert text.startswith("MIT License")
    shared = ROOT.parent / "LICENSE"  # sdk/LICENSE, when this runs from the repo rather than an sdist
    if shared.is_file():
        assert text == shared.read_text(encoding="utf-8")
    assert re.search(r'^license-files = \["LICENSE"\]$', PYPROJECT, re.M)


def test_the_built_wheel_and_sdist_carry_the_license(tmp_path):
    pytest.importorskip("hatchling")
    from hatchling.builders.sdist import SdistBuilder
    from hatchling.builders.wheel import WheelBuilder

    version = oddsfloor.__version__
    wheel = next(WheelBuilder(str(ROOT)).build(directory=str(tmp_path), versions=["standard"]))
    sdist = next(SdistBuilder(str(ROOT)).build(directory=str(tmp_path), versions=["standard"]))
    with zipfile.ZipFile(wheel) as z:
        assert f"oddsfloor-{version}.dist-info/licenses/LICENSE" in z.namelist()
        metadata = z.read(f"oddsfloor-{version}.dist-info/METADATA").decode()
    assert "License-File: LICENSE" in metadata.splitlines()
    with tarfile.open(sdist) as t:
        assert f"oddsfloor-{version}/LICENSE" in t.getnames()


def test_the_stream_extra_names_the_websockets_releases_tested():
    # 15 is the first with keepalive pings on the threading client; 17 is the newest tested.
    assert re.search(r'^stream = \["websockets>=15,<18"\]$', PYPROJECT, re.M)


def test_the_version_is_the_same_in_pyproject_and_the_package():
    pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert re.search(r'^version = "([^"]+)"', pyproject, re.M).group(1) == oddsfloor.__version__


def test_every_source_file_parses_as_python_3_9():
    # requires-python is >=3.9, and the tests here run on a newer Python. This catches
    # syntax 3.9 doesn't have (match, `except*`, parenthesised context managers...).
    assert SOURCES
    for path in SOURCES:
        ast.parse(path.read_text(encoding="utf-8"), filename=str(path), feature_version=(3, 9))


def test_the_rest_client_imports_only_the_standard_library():
    allowed_third_party = {"websockets"}  # only inside the stream, loaded when it's used
    for path in SOURCES:
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.level == 0:
                top = node.module.split(".")[0]
            elif isinstance(node, ast.Import):
                top = node.names[0].name.split(".")[0]
            else:
                continue
            if top in allowed_third_party:
                assert path.name == "stream.py", f"{path.name} imports {top}"
                continue
            assert top in _STDLIB, f"{path.name} imports {top}"


_STDLIB = {
    "__future__", "ast", "collections", "contextlib", "email", "gzip", "http", "json", "os", "random",
    "re", "threading", "time", "typing", "urllib",
}
