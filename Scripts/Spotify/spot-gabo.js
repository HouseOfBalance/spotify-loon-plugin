// Drop gabo telemetry events locally with an empty 200 response.
// Intentionally omits alt-svc (h3) so the client does not retry blocked QUIC.
$done({
  response: {
    status: 200,
    headers: {
      "cache-control": "no-cache",
      "content-length": "0",
      "strict-transport-security": "max-age=31536000",
      "x-content-type-options": "nosniff",
      "date": new Date().toUTCString(),
      "server": "envoy",
      "via": "HTTP/2 edgeproxy, 1.1 google",
    },
    body: "",
  },
});
