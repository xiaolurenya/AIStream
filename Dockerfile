FROM xiaoluya/aistream:latest
COPY VERSION /app/VERSION
COPY server.js /app/server.js
COPY public /app/public
