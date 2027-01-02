FROM node:24-alpine

RUN apk add --no-cache ffmpeg tini

WORKDIR /app

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node mobile/neo-homes/package.json ./mobile/neo-homes/package.json
COPY --chown=node:node platform/neo-api/package.json ./platform/neo-api/package.json
RUN npm ci --workspace @neo/api --include-workspace-root=false

COPY --chown=node:node platform/neo-api ./platform/neo-api
COPY --chown=node:node whatsapp ./whatsapp
COPY --chown=node:node landing ./landing
COPY --chown=node:node docs ./docs

# A failed compile must fail the image build, never the container start.
RUN node platform/neo-api/scripts/build-server.mjs

RUN mkdir -p /app/data /app/artifacts && \
    ln -s /app/data /app/platform/neo-api/data && \
    ln -s /app/artifacts /app/platform/neo-api/artifacts && \
    chown -R node:node /app/data /app/artifacts

WORKDIR /app/platform/neo-api

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

# tini delivers a stop signal that arrives before the server has installed its own handlers.
# To run from TypeScript source again: CMD ["npm", "start"].
CMD ["tini", "--", "node", "--enable-source-maps", "dist/entry/dev-server.mjs"]
