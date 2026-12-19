"""The Dockerfile's PIERIA_RELEASE default must track config.APP_VERSION so each release misses the
cached apt layer (appliance updater builds with Docker's cache)."""

import re
from pathlib import Path

import config


def test_dockerfile_release_arg_matches_app_version():
    text = (Path(__file__).resolve().parent.parent / "Dockerfile").read_text()
    m = re.search(r"^ARG PIERIA_RELEASE=(\S+)\s*$", text, re.M)
    assert m, "Dockerfile lost its ARG PIERIA_RELEASE"
    assert m.group(1) == config.APP_VERSION, "bump ARG PIERIA_RELEASE in the Dockerfile with APP_VERSION"
    assert "${PIERIA_RELEASE}" in text.split("ARG PIERIA_RELEASE")[1].split("COPY")[0]
