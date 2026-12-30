# Remote Chromium for dsh-webpilot.
#
# The browser runs in Debian 12 because hosts like CentOS 7 (glibc 2.17) are
# older than Chromium's minimum glibc. The plugin passes the complete Chromium
# command line; entrypoint.sh clears stale session snapshots and execs it.
FROM node:24-bookworm-slim

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      chromium \
      fonts-noto-cjk \
      fonts-liberation \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh

# Persistent profile, downloads and uploads are bind mounts provided by the unit.
VOLUME ["/profile", "/downloads", "/uploads"]

ENV CDP_PORT=9222
EXPOSE 9222
ENTRYPOINT ["/entrypoint.sh"]
