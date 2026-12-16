# syntax=docker/dockerfile:1
# Container image of the WAN tracker (Go backend with the frontend embedded).
# It runs ON the router: host network + host PID + NET_ADMIN, after docker/host-setup.sh.
# See README「Docker 运行」. Published multi-arch to ghcr.io by .github/workflows/docker.yml.

# Frontend: built once on the build machine (output is architecture-independent).
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /src/wan-tracker/frontend
COPY wan-tracker/frontend/package.json wan-tracker/frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY wan-tracker/frontend/ ./
# vite writes to ../../wan-tracker-native/go/static
RUN npm run build

# Backend: cross-compiled for the target platform (static binary, no cgo).
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS go
ARG TARGETOS TARGETARCH TARGETVARIANT
ARG VERSION=dev
WORKDIR /src/wan-tracker-native/go
ENV GOFLAGS=-mod=mod CGO_ENABLED=0
COPY wan-tracker-native/go/go.mod ./
RUN go mod download
COPY wan-tracker-native/go/ ./
COPY --from=web /src/wan-tracker-native/go/static ./static
RUN GOOS=$TARGETOS GOARCH=$TARGETARCH GOARM=${TARGETVARIANT#v} \
    go build -trimpath -ldflags="-s -w -X main.version=$VERSION" -o /out/wan-tracker .

# nft: ban entries go into the host's inet fw4 sets; busybox pidof/kill: SIGHUP the host's ulogd.
FROM alpine:3.22
RUN apk add --no-cache nftables
COPY --from=go /out/wan-tracker /usr/bin/wan-tracker
COPY docker/entrypoint.sh /entrypoint.sh
EXPOSE 8088
ENTRYPOINT ["/entrypoint.sh"]
