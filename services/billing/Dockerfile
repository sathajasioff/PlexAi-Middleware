FROM node:22-alpine
WORKDIR /app
COPY . .
RUN npm ci && npm run build --workspace=@plexai-mw/billing
CMD ["npm", "run", "start", "--workspace=@plexai-mw/billing"]
