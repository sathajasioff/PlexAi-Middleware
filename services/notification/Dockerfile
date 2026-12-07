FROM node:22-alpine
WORKDIR /app
COPY . .
RUN npm ci && npm run build --workspace=@plexai-mw/notification
CMD ["npm", "run", "start", "--workspace=@plexai-mw/notification"]
