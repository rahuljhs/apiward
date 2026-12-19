# The service (docs/service.md). Build the package first: npm run build
FROM node:26-alpine
LABEL org.opencontainers.image.source="https://github.com/rahuljhs/apiward" \
      org.opencontainers.image.description="Checks API descriptions against rules and finds breaking changes" \
      org.opencontainers.image.licenses="Apache-2.0"
ENV NODE_ENV=production
COPY build/apiward /opt/apiward
RUN ln -s /opt/apiward/cli/src/main.js /usr/local/bin/apiward && chmod +x /opt/apiward/cli/src/main.js && mkdir /rules
# Your rules: mount a folder here, or COPY it in an image of your own
WORKDIR /rules
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["apiward"]
CMD ["serve", "--host", "0.0.0.0"]
