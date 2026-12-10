# The NinjaOne plugin's container. Build from the repository root (the plugin uses the SDK in sdk/):
#   docker build -f plugins/ninjaone/Dockerfile -t businesssuite-ninjaone .
FROM node:22-slim
ENV NODE_ENV=production DATA_DIR=/data PORT=3910 NODE_NO_WARNINGS=1
WORKDIR /app
COPY package.json ./
COPY sdk/sxp.mjs sdk/
COPY plugins/ninjaone/server.mjs plugins/ninjaone/
COPY plugins/ninjaone/src plugins/ninjaone/src
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3910
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3910)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "plugins/ninjaone/server.mjs"]
