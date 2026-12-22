import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { HOST, PORTS, observe, httpSummary, provenance, requestOrigin } from "./observe-production-network.mjs";

const PLAINTEXT_HTTP_PORTS = [80, 3000, 2019, 5555, 8080];

function httpResponse(statusLine, headers = [], body = "") {
  return `${statusLine}\r\n${headers.join("\r\n")}\r\n\r\n${body}`;
}

test("requestOrigin reflects TLS on 443, plaintext HTTP on other ports, and IPv6 bracketing", () => {
  assert.equal(requestOrigin(443), `https://${HOST}`);
  assert.equal(requestOrigin(80), `http://${HOST}`);
  assert.equal(requestOrigin(3000), `http://${HOST}:3000`);
  assert.equal(requestOrigin(2019), `http://${HOST}:2019`);
  assert.equal(requestOrigin(5555), `http://${HOST}:5555`);
  assert.equal(requestOrigin(8080), `http://${HOST}:8080`);
  assert.equal(requestOrigin(8443), `http://${HOST}:8443`);
  assert.equal(requestOrigin(undefined), `http://${HOST}`);
  assert.equal(requestOrigin("443"), `http://${HOST}`);
  assert.equal(requestOrigin("80"), `http://${HOST}`);
  assert.equal(requestOrigin(0), `http://${HOST}`);
  assert.equal(requestOrigin(70000), `http://${HOST}`);
  assert.equal(requestOrigin(443, "2001:db8::1"), "https://[2001:db8::1]");
  assert.equal(requestOrigin(80, "2001:db8::1"), "http://[2001:db8::1]");
  assert.equal(requestOrigin(8080, "2001:db8::1"), "http://[2001:db8::1]:8080");
  assert.equal(requestOrigin(443, "[2001:db8::1]"), "https://[2001:db8::1]");
});

test("redirects expose only origin classification, never response credentials or extra headers", () => {
  const summary = httpSummary(
    httpResponse(
      "HTTP/1.1 302 Found",
      [
        `Location: https://${HOST}/reset/private-token?secret=private-query#private-fragment`,
        "Set-Cookie: private-cookie",
        "Strict-Transport-Security: max-age=31536000; includeSubDomains",
      ],
      "private-body",
    ),
    80,
  );
  assert.deepEqual(summary, { httpStatus: 302, redirect: "canonical-https-origin", tlsValidated: false });
  assert.ok(!JSON.stringify(summary).includes("private"));
  assert.ok(!JSON.stringify(summary).includes("max-age"));
  assert.equal(httpSummary("HTTP/1.1 200 OK\r\n", 80), null);

  const withCredentials = httpSummary(
    httpResponse("HTTP/1.1 302 Found", [`Location: https://private-user:private-pass@${HOST}/signin`]),
    80,
  );
  assert.deepEqual(withCredentials, { httpStatus: 302, redirect: "canonical-https-origin", tlsValidated: false });
  assert.ok(!JSON.stringify(withCredentials).includes("private"));
});

test("relative and protocol-relative redirects on plaintext HTTP ports classify as other-origin", () => {
  for (const port of [...PLAINTEXT_HTTP_PORTS, 8443]) {
    for (const location of [
      "/signin",
      "signin",
      "./signin",
      "../signin",
      "?next=/a",
      "#frag",
      `//${HOST}/signin`,
      `//${HOST}:443/signin`,
      `//${HOST.toUpperCase()}/signin`,
    ]) {
      const summary = httpSummary(httpResponse("HTTP/1.1 302 Found", [`Location: ${location}`]), port);
      assert.deepEqual(
        summary,
        { httpStatus: 302, redirect: "other-origin", tlsValidated: false },
        `port ${port} with Location: ${location}`,
      );
    }
  }
});

test("absolute canonical HTTPS redirects classify as canonical-https-origin on every HTTP port", () => {
  for (const port of [443, ...PLAINTEXT_HTTP_PORTS, 8443]) {
    for (const [headerName, location] of [
      ["Location", `https://${HOST}/signin`],
      ["LOCATION", `HTTPS://${HOST.toUpperCase()}/signin`],
      ["LoCaTiOn", `https://${HOST}:443/signin`],
      ["Location", `  https://${HOST}/signin   `],
    ]) {
      const summary = httpSummary(httpResponse("HTTP/1.1 308 Permanent Redirect", [`${headerName}: ${location}`]), port);
      assert.deepEqual(
        summary,
        { httpStatus: 308, redirect: "canonical-https-origin", tlsValidated: port === 443 },
        `port ${port} with ${headerName}: ${location}`,
      );
    }
  }
});

test("relative and protocol-relative redirects on port 443 classify as canonical-https-origin", () => {
  for (const location of [
    "/signin",
    "signin",
    "./signin",
    "?next=/a",
    "#frag",
    `//${HOST}/signin`,
    `//${HOST}:443/signin`,
    `//${HOST.toUpperCase()}/signin`,
  ]) {
    const summary = httpSummary(httpResponse("HTTP/1.1 307 Temporary Redirect", [`Location: ${location}`]), 443);
    assert.deepEqual(
      summary,
      { httpStatus: 307, redirect: "canonical-https-origin", tlsValidated: true },
      `port 443 with Location: ${location}`,
    );
  }
});

test("HTTP downgrades, cross-origin targets, and non-default ports classify as other-origin", () => {
  for (const port of [80, 443, 3000]) {
    for (const location of [
      `http://${HOST}/signin`,
      `http://${HOST}:80/signin`,
      `http://${HOST}:3000/signin`,
      `https://${HOST}:8443/signin`,
      `https://evil.example/signin`,
      `https://${HOST}.evil.example/signin`,
      `https://sub.${HOST}/signin`,
      `//evil.example/signin`,
      `//${HOST}@evil.example/signin`,
      "\\\\evil.example/signin",
      "/\\evil.example",
      "javascript:alert(1)",
    ]) {
      const summary = httpSummary(httpResponse("HTTP/1.1 301 Moved Permanently", [`Location: ${location}`]), port);
      assert.deepEqual(
        summary,
        { httpStatus: 301, redirect: "other-origin", tlsValidated: port === 443 },
        `port ${port} with Location: ${location}`,
      );
    }
  }
});

test("200 OK, missing/empty Location, body Location lines, and malformed Location are handled safely", () => {
  assert.deepEqual(
    httpSummary(
      httpResponse(
        "HTTP/1.1 200 OK",
        [
          "Content-Type: text/plain",
          "Strict-Transport-Security: max-age=63072000",
          `Content-Location: https://${HOST}/signin`,
        ],
        `Location: https://${HOST}/signin\r\n`,
      ),
      443,
    ),
    { httpStatus: 200, redirect: null, tlsValidated: true },
  );

  assert.deepEqual(
    httpSummary(httpResponse("HTTP/1.0 200 OK", ["Server: test"]), 80),
    { httpStatus: 200, redirect: null, tlsValidated: false },
  );

  assert.deepEqual(
    httpSummary(httpResponse("HTTP/2 204 No Content", []), 443),
    { httpStatus: 204, redirect: null, tlsValidated: true },
  );

  for (const emptyHeader of ["Location:", "Location:   \t  "]) {
    assert.deepEqual(
      httpSummary(
        httpResponse("HTTP/1.1 302 Found", [emptyHeader, `X-Next: https://${HOST}/signin`]),
        443,
      ),
      { httpStatus: 302, redirect: null, tlsValidated: true },
      `empty header: ${JSON.stringify(emptyHeader)}`,
    );
  }

  for (const malformed of ["http://[::1", "http://", `https://${HOST}:99999/signin`, `https://${HOST}:bad/signin`]) {
    assert.deepEqual(
      httpSummary(httpResponse("HTTP/1.1 302 Found", [`Location: ${malformed}`]), 80),
      { httpStatus: 302, redirect: "invalid-location", tlsValidated: false },
      `malformed Location: ${malformed}`,
    );
  }

  assert.deepEqual(
    httpSummary(
      httpResponse("HTTP/1.1 302 Found", [
        `Location: https://${HOST}/signin`,
        "Location: https://evil.example/signin",
      ]),
      80,
    ),
    { httpStatus: 302, redirect: "invalid-location", tlsValidated: false },
  );

  assert.equal(httpSummary("NOT-HTTP 200 OK\r\n\r\n", 80), null);
  assert.equal(httpSummary("garbage\r\nHTTP/1.1 200 OK\r\n\r\n", 80), null);
  assert.equal(httpSummary("HTTP/1.1 302 Found\nLocation: /signin\n\n", 443), null);
  assert.deepEqual(
    httpSummary(httpResponse("HTTP/1.1 302 Found", ["Location: /signin"]), "443"),
    { httpStatus: 302, redirect: "other-origin", tlsValidated: false },
  );
});

test("only hosted workflow context is described as the independent vantage", () => {
  assert.match(provenance({}).vantage, /Unverified local/);
  assert.match(provenance({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" }).vantage, /Unverified local/);
  assert.deepEqual(provenance({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted", RUNNER_OS: "Linux", GITHUB_RUN_ID: "123", GITHUB_SHA: "abc" }),
    { vantage: "GitHub-hosted runner", runnerOS: "Linux", runId: "123", commit: "abc" });
});

test("production matrix is fixed and contains every documented boundary", () => {
  assert.equal(HOST, "pt.shbs.org.cn");
  assert.deepEqual(PORTS, [22, 80, 443, 3000, 5432, 2019, 5555, 8080]);
});

test("silent peers are bounded and remain inconclusive", async () => {
  const sockets = new Set();
  const server = net.createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await observe("127.0.0.1", 4, server.address().port, 80);
    assert.equal(result.connected, true);
    assert.equal(result.outcome, "connected-no-protocol");
    assert.ok(result.elapsedMs < 2000);
  } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
});

test("unrecognized data is capped and never exported", async () => {
  const server = net.createServer(socket => { socket.on("error", () => {}); socket.end("private-body".repeat(500)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await observe("127.0.0.1", 4, server.address().port, 500);
    assert.equal(result.outcome, "unrecognized-response");
    assert.equal(result.protocol, null);
    assert.ok(!JSON.stringify(result).includes("private-body"));
  } finally { await new Promise(resolve => server.close(resolve)); }
});
