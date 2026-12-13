# A comms host in a container (used by Render; works anywhere Docker runs).
FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
COPY ui ui
# the bot kit, its guide and the example bots are built into the host (served at /sdk/)
COPY sdk sdk
COPY docs/bot-api.md docs/bot-api.md
# the license and the list of parts made by others are shown in Settings → About
COPY LICENSE.txt THIRD-PARTY-NOTICES.txt build.rs ./
RUN cargo build --release --locked --no-default-features && strip target/release/comms

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
 && useradd --system --home /data comms && mkdir -p /data && chown comms /data
COPY --from=build /src/target/release/comms /usr/local/bin/comms
ENV COMMS_DATA=/data
VOLUME /data
EXPOSE 8740 3478/udp 3479/udp
HEALTHCHECK CMD curl -fs http://127.0.0.1:${PORT:-8740}/api/info || exit 1
# Starts as root only to hand the data folder to the comms user (a mounted disk can arrive
# owned by root), then runs the host as that user.
CMD ["sh", "-c", "chown -R comms /data 2>/dev/null; exec setpriv --reuid=comms --regid=comms --init-groups comms serve"]
