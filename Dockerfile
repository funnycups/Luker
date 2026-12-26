FROM node:lts-alpine3.24

# Arguments
ARG APP_HOME=/home/node/app

# Install system dependencies
# "Don't rely on the base image for tools; if you call it, you install it." ;)
RUN apk add --no-cache gcompat tini git git-lfs su-exec shadow dos2unix

# Create app directory and set ownership
WORKDIR ${APP_HOME}
RUN chown node:node ${APP_HOME}

# Set NODE_ENV to production
ENV NODE_ENV=production

# Bundle app source and set ownership
COPY --chown=node:node . ./

RUN \
  echo "*** Install npm packages ***" && \
  npm ci --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts && \
  npm run storage:install-sqlite && \
  npm cache clean --force

# A rebuild that silently skips its script would leave the SQLite backend broken
# until the first migration. Fail the image build instead.
RUN node --input-type=module -e "import Database from 'better-sqlite3'; new Database(':memory:').close()"

# Create config directory and link config.yaml. Added hardcoded dirs(constants.js?)
# that must be present for Non-Root Mode and volumeless docker runs.
RUN \
  rm -f "config.yaml" || true && \
  mkdir -p config data plugins public/scripts/extensions/third-party backups && \
  chown -R node:node config data plugins public/scripts/extensions/third-party backups && \
  ln -s "./config/config.yaml" "config.yaml"

# Bake git build metadata into the image filesystem before bundling so container
# upgrades that preserve prior Config.Env cannot pin stale git revisions.
ARG LUKER_GIT_REVISION=""
ARG LUKER_GIT_BRANCH=""
RUN \
  LUKER_GIT_REVISION="${LUKER_GIT_REVISION}" \
  LUKER_GIT_BRANCH="${LUKER_GIT_BRANCH}" \
  node --input-type=module -e "import { resolveGitBuildMeta, writeBuildMetaFile } from './scripts/build-meta.mjs'; writeBuildMetaFile('.', resolveGitBuildMeta(null, process.env));" && \
  chown node:node .luker-build-meta.json

# Pre-compile public libraries and stage prebuilt bundle directory
RUN \
  echo "*** Run Webpack ***" && \
  node "./docker/build-lib.js" && \
  rm -rf ./dist/_webpack/*/cache && \
  chown -R node:node ./dist

ENV LUKER_PREBUILT_BUNDLES_DIR=${APP_HOME}/dist/_prebuilt-bundles

# Set the entrypoint script and cleanup
RUN \
  echo "*** Cleanup ***" && \
  mv "./docker/docker-entrypoint.sh" "./" && \
  echo "*** Make docker-entrypoint.sh executable ***" && \
  chmod +x "./docker-entrypoint.sh" && \
  echo "*** Convert line endings to Unix format ***" && \
  dos2unix "./docker-entrypoint.sh" && \
  rm -rf "./docker"

# Fix extension repos permissions
RUN git config --global --add safe.directory "*"

EXPOSE 8000

# Ensure proper handling of kernel signals
ENTRYPOINT ["tini", "--", "./docker-entrypoint.sh"]
