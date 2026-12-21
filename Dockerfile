# Official Python 3.11-slim image for a small footprint, on Debian TRIXIE (13) since 1.1.5 (ADR-154,
# supersedes ADR-132's bookworm pin) — the same Debian release as new appliance images (ADR-149). Its
# OpenSSL 3.5 gives outbound HTTPS hybrid post-quantum key exchange. Pinned by multi-arch index digest so
# the resolved patch level is checkable from the repo: python:3.11.18-slim-trixie
# (`docker buildx imagetools inspect python:3.11.18-slim-trixie`), past the 3.11.13 floor that closes
# the tarfile-extraction-filter CVE cluster (CVE-2024-12718, CVE-2025-4138/4330/4517).
# Because of the digest pin a plain rebuild never picks up Debian security fixes; Dependabot
# (.github/dependabot.yml) proposes digest bumps weekly.
FROM python:3.11.18-slim-trixie@sha256:d53230baf257e695b3d3096b8bfe47bb24ebde171eb74b9d3c5164cf017849cf

# Set the working directory inside the container
WORKDIR /app

# Install system dependencies if needed (e.g., for Pillow). `upgrade` first: the official base image lags
# Debian security (2026-11-28: a fresh 3.11.18 digest still missed 5 deb12 security fixes), so every
# build takes whatever Debian has published since the base was cut.
# PIERIA_RELEASE: the appliance updater rebuilds with Docker's cache, which would reuse this layer and
# skip Debian fixes. Bumping the default each release (a test pins it to config.APP_VERSION) changes the
# RUN text and so misses the cache.
ARG PIERIA_RELEASE=1.2.1
RUN echo "apt layer for Pieria ${PIERIA_RELEASE}" \
    && apt-get update && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# Copy only the requirements file first to leverage Docker's cache
COPY requirements.txt .

# Install Python dependencies
RUN pip install --no-cache-dir -r requirements.txt

# Copy the rest of the application code
COPY . .
RUN chmod +x docker-entrypoint.sh

# Run as a non-root user (C1 hardening: contains any future write-primitive). uid/gid 1000 matches the
# host owner of the ./Artwork and ./data bind mounts on the Pi and the dev laptop, so the unprivileged
# container can still create/write library files, the SQLite DB, and the appliance request files.
# /app/data and /app/Artwork are dockerignored, so they don't exist in the image; create them BEFORE the
# chown so a fresh NAMED volume mounted there inherits uid 1000 ownership (otherwise it is root-owned
# and the app can't write to it — the published-image compose in deploy/docker/ relies on this).
RUN groupadd -g 1000 app && useradd -m -u 1000 -g 1000 app \
    && mkdir -p /app/data /app/Artwork && chown -R app:app /app
USER app

# Expose the port the app runs on
EXPOSE 8000

# ENTRYPOINT migrates once (single process) then exec's the command below — see docker-entrypoint.sh
# (ADR-037). ENTRYPOINT (not CMD) so the appliance compose's `command:` override still gets migrated-first.
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "4"]
