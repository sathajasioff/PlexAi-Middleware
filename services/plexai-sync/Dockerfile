FROM node:22-alpine
WORKDIR /app
COPY . .
RUN npm ci && npm run build --workspace=@plexai-mw/plexai-sync
CMD ["npm", "run", "start", "--workspace=@plexai-mw/plexai-sync"]
