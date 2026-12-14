# syntax=docker/dockerfile:1
# Behind a TLS-intercepting proxy, pass its CA as an optional secret (never baked into a layer):
#   docker build --secret id=extra_ca,src=/path/to/ca.crt --build-arg HTTPS_PROXY=... ...
# Web image. Build from the REPOSITORY ROOT:  docker build -f apps/web/Dockerfile -t dispute-desk-web .
# Stage 1 builds the static app; stage 2 serves it with nginx as a NON-ROOT user (port 8080) and
# proxies /api, /healthz and /readyz to the API (same origin, ADR-016).

# Base images are build args so a mirror can be used, e.g. when Docker Hub rate-limits:
#   --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:22-bookworm-slim
ARG NODE_IMAGE=node:22-bookworm-slim
#   --build-arg NGINX_IMAGE=public.ecr.aws/nginx/nginx-unprivileged:1.27-alpine
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.27-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN --mount=type=secret,id=extra_ca,required=false \
    sh -c 'if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; npm ci --no-audit --no-fund'
COPY tsconfig.base.json ./
# The web app imports the shared money module from the API sources (ADR-018).
COPY apps/api/src/money.ts apps/api/src/money.ts
COPY apps/web apps/web
RUN npm run build -w @dispute-desk/web

FROM ${NGINX_IMAGE} AS runtime
# API_UPSTREAM is substituted into the config at container start (nginx's template mechanism).
ENV API_UPSTREAM=http://api:3000
COPY apps/web/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
USER 101
