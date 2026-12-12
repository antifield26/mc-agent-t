FROM node:26-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@10.34.9
COPY . .
ENV CI=true
RUN pnpm install --frozen-lockfile && pnpm build && pnpm install --prod --frozen-lockfile --offline
FROM node:26-bookworm-slim
ENV NODE_ENV=production HTTP_HOST=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/LICENSE ./LICENSE
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/apps/dashboard/dist ./apps/dashboard/dist
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3180
CMD ["node","dist/apps/agent/main.js"]
