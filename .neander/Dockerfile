ARG NEANDER_RUNTIME_BASE=alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
FROM node:26.14.0-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS build
WORKDIR /app
RUN npm install -g pnpm@11.18.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM ${NEANDER_RUNTIME_BASE}
RUN apk upgrade --no-cache \
    && apk add --no-cache ca-certificates libstdc++ libatomic libcrypto3 libssl3 \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
ENV NODE_ENV=production PORT=8080 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=1000:1000 /app/.next/standalone ./
COPY --from=build --chown=1000:1000 /app/.next/static ./.next/static
COPY --from=build --chown=1000:1000 /app/public ./public
COPY .neander/entrypoint.sh /entrypoint.sh
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]
CMD ["node", "server.js"]
