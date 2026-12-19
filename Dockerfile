FROM xiaoluya/aistream:latest
# 先清空旧镜像里可能残留的第三方爬虫文件，再放入纯净版本
RUN rm -rf /app/public/py /app/public/*.py /app/public/*.jar && mkdir -p /app/public
COPY VERSION /app/VERSION
COPY server.js /app/server.js
COPY public /app/public
