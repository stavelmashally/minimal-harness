FROM node:26-slim
WORKDIR /app

# Node.js 26 has no corepack. Install the pnpm version that package.json pins.
COPY package.json pnpm-lock.yaml ./
RUN npm install --global "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")" \
  && pnpm install --frozen-lockfile --prod

COPY harness.config.ts ./
COPY src ./src
COPY examples ./examples

# The CLI needs no root rights. The image has the user `node`.
USER node

ENTRYPOINT ["node", "src/cli.ts"]
