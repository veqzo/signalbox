# syntax=docker/dockerfile:1
#
# Paseo host #2: the official Paseo image plus the agent CLIs and toolchains.
# Base image facts (Paseo v0.18.2, docker/base/Dockerfile): node:22-bookworm-slim,
# user paseo (1000:1000), HOME=/home/paseo, VOLUME /home/paseo, WORKDIR /workspace.
# The entrypoint starts as root, fixes volume ownership, then drops to paseo.
#
# No secret goes into this file or a build arg. Tokens come from the Dokploy
# environment at run time (see compose.yaml and .env.example).

# Base images are pinned by tag and multi-arch index digest. To update Paseo,
# change both parts (`docker buildx imagetools inspect <image>:<tag>` prints the
# digest) and refresh the schema (paseo/README.md).
ARG PASEO_IMAGE=ghcr.io/getpaseo/paseo:0.18.2@sha256:7cdb7a514f5b6036e0a2bab64caa8e114d303469286c68b3ea1ca4eb5ccf8348
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f

FROM ${UV_IMAGE} AS uv

FROM ${PASEO_IMAGE}

ARG TARGETARCH
ARG INSTALL_CLAUDE=true
ARG INSTALL_AGY=true
ARG INSTALL_OPENCODE=true
ARG CLAUDE_CODE_VERSION=2.1.332
# Keep in step with the version that docs/agents.md records as tested.
ARG OPENCODE_VERSION=2.4.6
ARG JDK_MAJOR=21
ARG RTK_VERSION=1.3.0
ARG RTK_SHA256_AMD64=46aee9a5e80b182a60b3c3b3f75d4265ba01fe63e99814011cbec7cdbfab9c0c
ARG RTK_SHA256_ARM64=d210b5e13b9b426f348248fb6b425c4739e62c38ff23b0bf7fb828c9365c353a
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256_AMD64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG GITLEAKS_SHA256_ARM64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
# Antigravity CLI release. Take all three values from the same version of the
# installer manifests:
# https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json
# https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json
# AGY_RELEASE is the path segment of "url" after antigravity-cli/.
ARG AGY_RELEASE=1.5.23-4790387785728000
ARG AGY_SHA512_AMD64=cc4e39f1b45ea810ffebb0616d0d411202462429078fc95bd70ca944f6d9845c55b07c2a768107b19460aa8b7cdd83ec6894d050d43eba56dcee36414ca88397
ARG AGY_SHA512_ARM64=88cae256113f33260a6bff218c23e69724f07d2e62a50637b0195b5082abd73e7d2189fde58ed7ee8d6014b1720e71feab529f9a3579ddc26834c3c9eeeaa4e3

# Claude Code and agy are pinned and owned by root, so agents cannot replace
# them and the self-updaters stay off. Update them with new values and a
# rebuild. AGY_CLI_DISABLE_AUTO_UPDATE is not documented: the name comes from
# the agy 1.5.18 binary. Root ownership blocks the update also without it.
ENV DISABLE_AUTOUPDATER=1 \
    AGY_CLI_DISABLE_AUTO_UPDATE=1 \
    RTK_SUPPRESS_HOOK_WARNING=1 \
    PATH=/opt/agy/bin:${PATH}

USER root

# Toolchains: gh (GitHub CLI), Temurin JDK for Kotlin/Gradle, jq and ripgrep for
# agents, build-essential as the C linker for Python wheels and Rust.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends gnupg; \
    install -d -m 0755 /etc/apt/keyrings; \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    curl -fsSL https://packages.adoptium.net/artifactory/api/gpg/key/public \
      | gpg --dearmor -o /etc/apt/keyrings/adoptium.gpg; \
    chmod 0644 /etc/apt/keyrings/*.gpg; \
    arch="$(dpkg --print-architecture)"; \
    echo "deb [arch=${arch} signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list; \
    echo "deb [signed-by=/etc/apt/keyrings/adoptium.gpg] https://packages.adoptium.net/artifactory/deb bookworm main" \
      > /etc/apt/sources.list.d/adoptium.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      build-essential \
      gh \
      jq \
      ripgrep \
      "temurin-${JDK_MAJOR}-jdk" \
      unzip; \
    apt-get purge -y --auto-remove gnupg; \
    rm -rf /var/lib/apt/lists/*

COPY --from=uv /uv /uvx /usr/local/bin/

# Install the OSS command filters for every agent and both agy homes.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) sha="${RTK_SHA256_AMD64}" ;; \
      arm64) sha="${RTK_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/rtk.deb \
      "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/rtk-oss_${RTK_VERSION}-1_${TARGETARCH}.deb"; \
    echo "${sha}  /tmp/rtk.deb" | sha256sum -c -; \
    dpkg -i /tmp/rtk.deb; \
    rm /tmp/rtk.deb; \
    rtk --version

# Pinned gitleaks binary for full-history secret checks in /open-source.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) arch=x64; sha="${GITLEAKS_SHA256_AMD64}" ;; \
      arm64) arch=arm64; sha="${GITLEAKS_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    mkdir -p /tmp/gitleaks; \
    curl -fsSL -o /tmp/gitleaks/gitleaks.tar.gz \
      "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz"; \
    echo "${sha}  /tmp/gitleaks/gitleaks.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gitleaks/gitleaks.tar.gz -C /tmp/gitleaks gitleaks; \
    install -m 0755 -o root -g root /tmp/gitleaks/gitleaks /usr/local/bin/gitleaks; \
    rm -rf /tmp/gitleaks; \
    gitleaks version

RUN set -eux; \
    case "${INSTALL_CLAUDE}" in \
      true|1) \
        npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; \
        npm cache clean --force; \
        claude --version ;; \
      false|0) \
        echo "Skipping Claude Code (INSTALL_CLAUDE=${INSTALL_CLAUDE})" ;; \
      *) \
        echo "Invalid INSTALL_CLAUDE=${INSTALL_CLAUDE} (expected true/false or 1/0)" >&2; exit 1 ;; \
    esac

# OpenCode CLI, pinned and owned by root like Claude Code. Sign in at run time;
# the sign-in stays in the home volume.
RUN set -eux; \
    case "${INSTALL_OPENCODE}" in \
      true|1) \
        npm install -g "@opencode/cli@${OPENCODE_VERSION}"; \
        npm cache clean --force; \
        opencode --version ;; \
      false|0) \
        echo "Skipping OpenCode (INSTALL_OPENCODE=${INSTALL_OPENCODE})" ;; \
      *) \
        echo "Invalid INSTALL_OPENCODE=${INSTALL_OPENCODE} (expected true/false or 1/0)" >&2; exit 1 ;; \
    esac

# Antigravity CLI from the pinned release. The SHA-512 is committed in this
# file, so a changed download stops the build.
RUN set -eux; \
    case "${INSTALL_AGY}" in \
      true|1) \
        case "${TARGETARCH}" in \
          amd64) dir=linux-x64; file=cli_linux_x64.tar.gz; sha="${AGY_SHA512_AMD64}" ;; \
          arm64) dir=linux-arm; file=cli_linux_arm64.tar.gz; sha="${AGY_SHA512_ARM64}" ;; \
          *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
        esac; \
        mkdir -p /tmp/agy /opt/agy/bin; \
        curl -fsSL -o /tmp/agy/agy.tar.gz \
          "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_RELEASE}/${dir}/${file}"; \
        echo "${sha}  /tmp/agy/agy.tar.gz" | sha512sum -c -; \
        tar -xzf /tmp/agy/agy.tar.gz -C /tmp/agy antigravity; \
        install -m 0755 -o root -g root /tmp/agy/antigravity /opt/agy/bin/agy; \
        rm -rf /tmp/agy; \
        /opt/agy/bin/agy --version ;; \
      false|0) \
        echo "Skipping Antigravity CLI (INSTALL_AGY=${INSTALL_AGY})" ;; \
      *) \
        echo "Invalid INSTALL_AGY=${INSTALL_AGY} (expected true/false or 1/0)" >&2; exit 1 ;; \
    esac

COPY --chmod=0755 bootstrap.sh /usr/local/bin/paseo-vps-bootstrap

# Stay root: the base entrypoint drops the daemon and every agent to paseo.
