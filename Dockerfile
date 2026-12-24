FROM node:22-alpine
# Threads 공개 페이지를 읽는 가상 브라우저(Chromium)
# tini: PID 1 로 두어 Chromium 이 남기는 좀비(defunct) 자식 프로세스를 수거한다.
#       node 를 PID 1 로 직접 띄우면 좀비가 수거되지 않아 프로세스가 쌓이고 메모리가 서서히 늘 수 있다.
RUN apk add --no-cache chromium font-noto-cjk tini
ENV CHROMIUM_PATH=/usr/bin/chromium
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
