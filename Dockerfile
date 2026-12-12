# A comms host in a container (used by Render; works anywhere Docker runs).
FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
COPY ui ui
RUN cargo build --release --locked && strip target/release/comms

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
 && useradd --system --home /data comms && mkdir -p /data && chown comms /data
COPY --from=build /src/target/release/comms /usr/local/bin/comms
USER comms
ENV COMMS_DATA=/data
VOLUME /data
EXPOSE 8740 3478/udp
HEALTHCHECK CMD curl -fs http://127.0.0.1:${PORT:-8740}/api/info || exit 1
CMD ["comms", "serve"]
