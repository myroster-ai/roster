# syntax=docker/dockerfile:1

# The Roster gateway image.
#
#   docker build -t roster:dev .
#   docker run --rm roster:dev token alice
#
# `build` has the compiler, the package manager and every development
# dependency, and is thrown away. The image that ships has Node, the bundle, its
# production dependencies and nothing else: no shell, no package manager, and it
# runs as an unprivileged user.
#
# Base images are pinned by digest, not tag. A tag can be repointed by whoever
# holds the repository; a digest cannot. The tag is kept beside it so the pin
# stays readable, and Dependabot moves both together.

# ---------------------------------------------------------------------------
# build
# ---------------------------------------------------------------------------
# Runs on the machine doing the build (`$BUILDPLATFORM`), whatever architecture
# the image is for. Everything this stage produces is JavaScript, which is the
# same on every architecture, so an arm64 image built on an amd64 machine needs
# no emulation. The one thing that makes this untrue is a dependency with
# compiled code in it, and the last step of this stage fails the build if one
# ever appears.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build

ENV PNPM_HOME=/pnpm \
    CI=true \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /repo

# pnpm at the exact version `packageManager` names in package.json.
COPY package.json ./
RUN corepack enable && corepack prepare --activate

# Download every package the lockfile names, before any source is copied, so
# this layer is reused until the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=roster-pnpm,target=/pnpm/store \
    pnpm fetch

COPY . .

# Development install, then the bundle. `--offline`: everything was fetched
# above, so nothing here may reach the network or resolve a new version.
RUN --mount=type=cache,id=roster-pnpm,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --filter "@roster/gateway-server..."

# Set by the release workflow from the git tag. A local build says "dev".
ARG ROSTER_VERSION=0.0.0-dev
RUN ROSTER_VERSION="$ROSTER_VERSION" pnpm --filter @roster/gateway-server run build

# Replace the development install with production dependencies only.
#
# `shamefully-hoist` links every installed package at the top of node_modules
# as well as where pnpm normally puts it. The bundle is a single file that
# imports packages declared by several workspace packages, and that top level
# is what lets it find all of them from one place. check-externals.mjs then
# proves that it can, and that no two workspace packages wanted different
# versions of one of them.
#
# Not `node-linker=hoisted`, which looks like the obvious way to get a flat
# tree: it lays out everything in the lockfile and ignores `--filter`, so the
# website's dependencies (Next.js, about 260 MB) end up in the gateway image.
RUN --mount=type=cache,id=roster-pnpm,target=/pnpm/store \
    find . -name node_modules -type d -prune -exec rm -rf {} + \
    && pnpm install --offline --frozen-lockfile --prod \
         --filter "@roster/gateway-server..." --config.shamefully-hoist=true \
    && node apps/gateway-server/check-externals.mjs \
    # Workspace packages are inside the bundle already. What is left of them in
    # node_modules is links to source directories the image does not contain.
    && rm -rf node_modules/@roster apps/gateway-server/node_modules/@roster \
              node_modules/.bin apps/gateway-server/node_modules/.bin \
    # See the note on this stage's FROM line: these files were installed for the
    # build machine's architecture, so compiled code among them would be wrong
    # in an image for any other.
    && native="$(find node_modules \( -name '*.node' -o -name 'binding.gyp' \) -print)" \
    && if [ -n "$native" ]; then \
         echo "A production dependency ships compiled code:"; echo "$native"; \
         echo "Build this stage for the target platform before shipping it."; exit 1; \
       fi

# ---------------------------------------------------------------------------
# node: the Node binary for the architecture the image is FOR
# ---------------------------------------------------------------------------
# Same image and digest as the build stage, without `--platform`, so this one
# resolves to the target architecture. Only /usr/local/bin/node is taken from it.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node

# ---------------------------------------------------------------------------
# runtime
# ---------------------------------------------------------------------------
# Distroless "cc": glibc and libstdc++, which is all the Node binary links
# against. No shell, no package manager, and an unprivileged user by default.
FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f

# Node comes from the official image, so its version is the one pinned in this
# file rather than whatever a base image last shipped.
COPY --from=node /usr/local/bin/node /usr/local/bin/node

# The layout mirrors the repository, because the code finds its files relative
# to its own location (see apps/gateway-server/src/paths.ts).
WORKDIR /app
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/apps/gateway-server/node_modules ./apps/gateway-server/node_modules
COPY --from=build /repo/apps/gateway-server/dist/roster.mjs /repo/apps/gateway-server/dist/roster.mjs.map ./apps/gateway-server/dist/
COPY --from=build /repo/packages/db/drizzle ./packages/db/drizzle
COPY --from=build /repo/assets/brand ./assets/brand
# The official MCP Registry reads this from the image config and requires it
# to equal "name" in server.json. An image without it cannot be published as
# io.github.myroster-ai/roster. The release workflow's own labels are a
# different set and do not replace this one.
LABEL io.modelcontextprotocol.server.name="io.github.myroster-ai/roster"
# The licence travels with the image. Each dependency keeps its own licence
# file inside node_modules.
COPY LICENSE NOTICE ./

# NODE_ENV=production also makes dev mode refuse to start: a container is never
# the place for a sign-in that trusts a header.
ENV NODE_ENV=production \
    PORT=8080
EXPOSE 8080
# The image's `nonroot` user, by number. Kubernetes can only enforce
# `runAsNonRoot` when it can read a numeric id from the image.
USER 65532:65532

# Asked of the process itself, because there is no curl or wget in this image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# `docker run <image>` starts the gateway. Anything after the image name is a
# Roster command instead: `migrate`, `token <name>`, `passkey <name>`, `stdio`,
# `version`, `help`.
# `stdio` lists tools for a directory and refuses every call. The gateway is
# still `serve`.
ENTRYPOINT ["/usr/local/bin/node", "--enable-source-maps", "/app/apps/gateway-server/dist/roster.mjs"]
CMD ["serve"]
