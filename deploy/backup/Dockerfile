# syntax=docker/dockerfile:1.7
#
# Backup and restore-verification tools (SC-009): pg_dump / pg_restore of the
# matching PostgreSQL major, age for encryption, rclone for R2.
#
# The PostgreSQL major must be >= the Neon server's major version (pg_dump
# refuses a newer server). Check it in the Neon console before the first run
# and change BASE_IMAGE (tag and digest) if Neon runs a newer major.
ARG BASE_IMAGE=postgres:17-trixie@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
FROM ${BASE_IMAGE}

RUN apt-get update \
 && apt-get install --yes --no-install-recommends age rclone ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --chmod=0755 entrypoint.sh /usr/local/bin/sc-backup-tool

# Never run as the postgres superuser inside the container.
USER nobody
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/sc-backup-tool"]
CMD ["help"]
