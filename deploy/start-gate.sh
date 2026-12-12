#!/bin/sh
# sazejchytre.cz — start gate, the FIRST process of every application,
# candidate and migration container (compose.yml, deploy.sh preflight).
#
# /run/sc-gate is the environment's state/gate directory, mounted read-only.
# It holds one file, `open`, with the current start token. A container starts
# its real command only if the token it was CREATED with equals the token that
# is in the file NOW. `deploy.sh stop --recovery` deletes the file, `resume`
# writes a new token, so:
#
#   - while a freeze holds nothing starts, whoever asks: a running deploy, an
#     orphaned `docker compose` client, the restart policy, a daemon restart
#     or `docker start` by hand;
#   - a container created before a freeze never starts again, not even after
#     the resume.
#
# Missing mount, missing file, empty token: closed. The token is not a secret;
# it only tells one authorisation to run from the next.
#
# POSIX sh (the images have no bash in common). No configuration on purpose.
current="$(cat /run/sc-gate/open 2>/dev/null)" || current=""
if [ -z "${SC_START_TOKEN:-}" ] || [ "$current" != "$SC_START_TOKEN" ]; then
  echo "sc-start-gate: CLOSED (recovery freeze, or a container of an earlier authorisation); not starting" >&2
  exit 75
fi
unset SC_START_TOKEN current
exec "$@"
