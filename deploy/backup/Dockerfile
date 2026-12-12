# syntax=docker/dockerfile:1.7
#
# Tools image of a release (SC-009): backups, restore verification, database
# role checks. pg_dump / pg_restore / psql of the matching PostgreSQL major,
# age for encryption, rclone for R2, ssh-keygen for manifest signatures.
#
# Published by .github/workflows/image.yml together with the runner and the
# migrator, attested, and named in the release record; deploy.sh and
# backup.sh use only the digest that record names.
#
# The PostgreSQL major must be >= the Neon server's major version (pg_dump
# refuses a newer server). Change BASE_IMAGE (tag and digest) if Neon runs a
# newer major.
ARG BASE_IMAGE=postgres:17-trixie@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
FROM ${BASE_IMAGE}

# Exact BINARY package versions (Debian madison, including binNMU suffixes)
# of the base image's Debian "trixie". A security update that
# supersedes one of them makes this build fail until the pin is updated in a
# reviewed change, which is the intent.
RUN apt-get update \
 && apt-get install --yes --no-install-recommends \
      age=1.2.1-1+b5 \
      rclone=1.60.1+dfsg-4 \
      openssh-client=1:10.0p1-7+deb13u4 \
      ca-certificates=20250419+deb13u1 \
 && rm -rf /var/lib/apt/lists/*

COPY --chmod=0755 entrypoint.sh /usr/local/bin/sc-backup-tool

# Never run as the postgres superuser inside the container.
USER nobody
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/sc-backup-tool"]
CMD ["help"]
