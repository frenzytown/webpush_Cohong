FROM node:24-alpine

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node . .

USER node
EXPOSE 3000
CMD ["npm", "start"]