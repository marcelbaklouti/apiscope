FROM node:24-bookworm AS builder
WORKDIR /app
RUN npm install --global pnpm@12.30.1
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile
RUN pnpm build
RUN pnpm --filter apiscope --prod deploy /app/pruned

FROM gcr.io/distroless/nodejs24-debian12:nonroot AS runtime
WORKDIR /app
COPY --from=builder --chown=65532:65532 /app/pruned ./
ENV NODE_ENV=production
USER 65532:65532
EXPOSE 4620
CMD ["dist/cli.js", "serve"]
