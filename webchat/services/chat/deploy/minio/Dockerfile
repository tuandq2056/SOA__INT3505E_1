FROM alpine:3.23
RUN apk add --no-cache minio && mkdir -p /data && chown minio:minio /data
USER minio
ENTRYPOINT ["minio"]
CMD ["server", "/data"]
