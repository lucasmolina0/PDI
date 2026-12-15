# Imagen fijada por versión (antes: oven/bun:latest, que cambia sin aviso).
# En producción fije además el digest: oven/bun:1.4.4-slim@sha256:...
FROM oven/bun:1.4.4-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-slim
WORKDIR /app
ENV ENTORNO=produccion PORT=8080
COPY --from=deps /app/node_modules ./node_modules
COPY package.json index.ts tsconfig.json ./
COPY src ./src
# Sin base de datos, sin .env, sin modelos copiados a mano: los modelos vienen del paquete npm fijado.
USER bun
EXPOSE 8080
CMD ["bun", "run", "index.ts"]
