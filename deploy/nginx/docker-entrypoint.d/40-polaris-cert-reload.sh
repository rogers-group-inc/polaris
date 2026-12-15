#!/bin/sh
# deploy/nginx/docker-entrypoint.d/40-polaris-cert-reload.sh — reloads the
# compose stack's nginx when Polaris replaces the certificate it serves.
#
# Mounted into the official nginx image's /docker-entrypoint.d/, whose
# entrypoint runs every executable *.sh there before starting nginx. Polaris
# (the web container) installs a renewed certificate by writing cert.pem.new /
# key.pem.new into ./state/nginx and renaming them into place (business rule
# 222, nginxApplyService.installServerCert). nginx reads its certificate only
# at start and on reload, so this loop compares the pair's sha256 every
# POLARIS_CERT_RELOAD_INTERVAL seconds (default 60) and reloads on a change.
#
# Why ./state/nginx is mounted as a DIRECTORY: a bind mount of a single file
# pins the inode it was given, so a file renamed over it on the host is never
# seen inside the container. The directory mount sees every rename.
#
# The key is renamed before the certificate, so one check can see a new key
# beside the old certificate. `nginx -t` refuses that pair; the loop then
# keeps the old sum and tries again at the next interval, by which time the
# certificate has arrived too.

set -eu

CERT=/etc/polaris-nginx/cert.pem
KEY=/etc/polaris-nginx/key.pem
INTERVAL="${POLARIS_CERT_RELOAD_INTERVAL:-60}"

pair_sum() {
  cat "$CERT" "$KEY" 2>/dev/null | sha256sum | cut -d ' ' -f 1
}

(
  last=$(pair_sum)
  while sleep "$INTERVAL"; do
    now=$(pair_sum)
    [ "$now" = "$last" ] && continue
    if nginx -t -q 2>/dev/null; then
      nginx -s reload && last=$now && echo "polaris-cert-reload: certificate changed, nginx reloaded"
    else
      echo "polaris-cert-reload: certificate changed but nginx -t fails; retrying in ${INTERVAL}s" >&2
    fi
  done
) &

exit 0
