# WebSocket Proxy

::: tip Resilient Streaming Over Unstable Networks
The WebSocket proxy multiplexes AI generation streams over a single persistent, auto-reconnecting tunnel with offset resumption, preventing long replies from breaking during mobile handovers or proxy timeouts.
:::

## The problem it solves

When every generation opens an independent HTTP request, brief network drops, Wi-Fi-to-cellular handovers, or aggressive proxy idle timeouts sever the stream and discard generated output.

The WebSocket proxy maintains one persistent connection between the browser and the Luker server shared across generation requests. After a disconnect, the client reconnects automatically and resumes streaming from the last received offset.

```d2
direction: down

HTTP: "Plain HTTP: a new connection per request" {
  H1: "Client"
  H2: "Server"
  H3: "Client"
  H4: "Server"
  H5: "Client"
  H6: "Server"

  H1 -> H2: "TCP + TLS handshake"
  H2 -> H1: "Response, then close" {style.stroke-dash: 3}
  H3 -> H4: "TCP + TLS handshake"
  H4 -> H3: "Response, then close" {style.stroke-dash: 3}
  H5 -> H6: "TCP + TLS handshake"
  H6 -> H5: "Response, then close" {style.stroke-dash: 3}
}

WS: "WebSocket proxy: one persistent tunnel" {
  W1: "Client"
  W2: "Server"

  W1 <-> W2: "Connect once"
  W2 <-> W1: "Heartbeat keeps it alive; requests share the link" {style.stroke-dash: 3}
}
```

## When it helps

- Switching between Wi-Fi and cellular networks on mobile devices.
- Reaching a remote Luker server across high-latency or lossy links.
- Generating long replies behind reverse proxies or firewalls that cut idle HTTP streams.

Luker activates the proxy automatically with zero configuration.

## Reliability

- **Heartbeat** — periodic keep-alive frames prevent intermediate proxies or firewalls from dropping idle tunnels.
- **Automatic reconnect** — unexpected drops reconnect automatically without reloading the page.
- **Resume from offset** — mid-stream disconnects resume from the last received byte offset with zero duplicated or missing text.
- **Task cleanup** — inactive generations expire automatically while active streams continue uninterrupted.

## Security

The tunnel verifies login state on establishment and routes every proxied request through the same authentication, session, and CSRF middleware as standard HTTP requests. Connection tickets are short-lived, single-use, excluded from URLs, and non-forgeable via headers or query parameters.

## Related pages

- [Performance Optimization](/operations/architecture/performance)
- [Unified Generation Layer](/operations/architecture/generation-layer)
- [Remote Access](/getting-started/deployment/remote-access)
