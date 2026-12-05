FROM node:24@sha256:a2bdd7dabee64357fd6291fe621977c33cda500d13e15dca3e0e92c9a3c9f3b1 AS node
WORKDIR /opt/hive
COPY ops/hive-relay/package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit

FROM scsibug/nostr-rs-relay:0.10.0@sha256:48d54c2d2781577cf3ed2951112f0953dc2c5e7c9d2ea20c64e8c0fa37d16e4d
USER root
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /opt/hive/node_modules /opt/hive/node_modules
COPY ops/hive-relay/config.toml /etc/hive-relay.toml
COPY ops/hive-relay/gateway.mjs ops/hive-relay/private-seed.mjs /opt/hive/ops/hive-relay/
COPY scripts/hive-relay-session.mjs /opt/hive/scripts/
COPY shared/hive-group.js shared/nostr-signing-guard.js shared/text-protocol.js /opt/hive/shared/
COPY --chmod=0755 ops/hive-relay/database.sh /opt/hive/database.sh
CMD ["sh", "-ec", "install -d -o appuser -g appuser /data/db /data/backup && install -d -m 0755 /data/policy && exec setpriv --reuid=appuser --regid=appuser --init-groups --no-new-privs node /opt/hive/ops/hive-relay/gateway.mjs"]
