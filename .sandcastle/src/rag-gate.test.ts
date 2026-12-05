/**
 * Tests for the RAG gate: sanitizeSlug, assessRag, and checkRagGate.
 * Uses a small stub HTTP server so neither the sidecar image nor Docker is needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { sanitizeSlug, assessRag, checkRagGate, reindexRag, deriveRagHost } from "./rag-gate.ts";

// ─── sanitizeSlug ────────────────────────────────────────────────────────────

test("sanitizeSlug: keeps ASCII letters, digits, and hyphens, lowercased", () => {
  assert.equal(sanitizeSlug("my-repo"), "my-repo");
  assert.equal(sanitizeSlug("MyRepo123"), "myrepo123");
});

test("sanitizeSlug: replaces slashes (owner/name) and other non-kept chars with _", () => {
  assert.equal(sanitizeSlug("lsfera/agentic-dev"), "lsfera_agentic-dev");
  // trailing `!` becomes `_` which is then trimmed
  assert.equal(sanitizeSlug("my org/My Repo!"), "my_org_my_repo");
});

test("sanitizeSlug: trims leading and trailing underscores", () => {
  assert.equal(sanitizeSlug("/leading"), "leading");
  assert.equal(sanitizeSlug("trailing/"), "trailing");
  assert.equal(sanitizeSlug("/both/"), "both");
});

test("sanitizeSlug: empty string stays empty", () => {
  assert.equal(sanitizeSlug(""), "");
});

// ─── deriveRagHost ───────────────────────────────────────────────────────────

test("deriveRagHost: basic owner/name", () => {
  const host = deriveRagHost("lsfera/agentic-dev");
  assert.ok(host !== null);
  const hash8 = createHash("sha256").update("lsfera/agentic-dev").digest("hex").slice(0, 8);
  assert.equal(host, `rag-agentic-dev-${hash8}`);
});

test("deriveRagHost: result is a valid DNS label (≤ 63 chars, no leading/trailing/doubled dashes)", () => {
  const cases = [
    "owner/my-repo",
    "org/Some_Project.v2",
    "a/b-c",
    "a-b/c",
    "x/" + "a".repeat(60),
  ];
  for (const slug of cases) {
    const host = deriveRagHost(slug);
    assert.ok(host !== null, slug);
    assert.ok(host.length <= 63, `${slug} → '${host}' length ${host.length}`);
    assert.ok(!/^-|-$|--/.test(host), `${slug} → '${host}' has illegal dash placement`);
    assert.match(host, /^[a-z0-9][a-z0-9-]*$/, `${slug} → '${host}'`);
  }
});

test("deriveRagHost: a/b-c and a-b/c produce different hostnames (hash disambiguates)", () => {
  const h1 = deriveRagHost("a/b-c");
  const h2 = deriveRagHost("a-b/c");
  assert.ok(h1 !== null);
  assert.ok(h2 !== null);
  assert.notEqual(h1, h2);
});

test("deriveRagHost: AGENTIC_RAG_HOST env var is not read here (pure function)", () => {
  // deriveRagHost is a pure function; env is read in main.ts, not here.
  const result = deriveRagHost("owner/repo");
  assert.ok(result !== null);
  assert.ok(result.startsWith("rag-"));
});

test("deriveRagHost: empty string returns null", () => {
  assert.equal(deriveRagHost(""), null);
});

test("deriveRagHost: name slug is lowercased and special chars become single dash", () => {
  const host = deriveRagHost("owner/My_Repo.v2");
  assert.ok(host !== null);
  assert.ok(host.startsWith("rag-my-repo-v2-"), host!);
});

test("deriveRagHost: very long name is capped so hostname ≤ 63 chars", () => {
  const longName = "owner/" + "a".repeat(60);
  const host = deriveRagHost(longName);
  assert.ok(host !== null);
  assert.ok(host!.length <= 63, `length ${host!.length}`);
});

// ─── assessRag ───────────────────────────────────────────────────────────────

test("assessRag: returns active when contract_version=1 and collection matches prefix", () => {
  const result = assessRag(
    { contract_version: 1, collection: "lsfera_agentic-dev__bge-m3__1024" },
    "lsfera/agentic-dev",
  );
  assert.deepEqual(result, { active: true, reason: "ok" });
});

test("assessRag: fails when response is not an object", () => {
  const result = assessRag("ok", "lsfera/agentic-dev");
  assert.equal(result.active, false);
  assert.match(result.reason, /not an object/);
});

test("assessRag: fails when response is null", () => {
  const result = assessRag(null, "lsfera/agentic-dev");
  assert.equal(result.active, false);
});

test("assessRag: fails when contract_version is 2", () => {
  const result = assessRag({ contract_version: 2, collection: "lsfera_agentic-dev__bge-m3__1024" }, "lsfera/agentic-dev");
  assert.equal(result.active, false);
  assert.match(result.reason, /contract_version/);
});

test("assessRag: fails when contract_version is missing", () => {
  const result = assessRag({ collection: "lsfera_agentic-dev__bge-m3__1024" }, "lsfera/agentic-dev");
  assert.equal(result.active, false);
  assert.match(result.reason, /contract_version/);
});

test("assessRag: fails when collection is null", () => {
  const result = assessRag({ contract_version: 1, collection: null }, "lsfera/agentic-dev");
  assert.equal(result.active, false);
  assert.match(result.reason, /collection/);
});

test("assessRag: fails when collection is for another repo", () => {
  const result = assessRag(
    { contract_version: 1, collection: "other_repo__bge-m3__1024" },
    "lsfera/agentic-dev",
  );
  assert.equal(result.active, false);
  assert.match(result.reason, /does not begin with/);
});

test("assessRag: collection must start with sanitized repo slug + __", () => {
  // "my-project" slug sanitized is "my-project"; collection must begin with "my-project__"
  const result = assessRag(
    { contract_version: 1, collection: "my-project__bge-m3__1024" },
    "my-project",
  );
  assert.deepEqual(result, { active: true, reason: "ok" });
});

test("assessRag: owner/name slug sanitized to owner_name__", () => {
  // "/" becomes "_": "owner/name" → "owner_name"
  const result = assessRag(
    { contract_version: 1, collection: "owner_name__bge-m3__1024" },
    "owner/name",
  );
  assert.deepEqual(result, { active: true, reason: "ok" });
});

// ─── checkRagGate (with stub HTTP server) ────────────────────────────────────

function startStubServer(handler: (body: object, status?: number) => void | object): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      const response = handler({});
      res.setHeader("Content-Type", "application/json");
      res.writeHead(200);
      res.end(JSON.stringify(response ?? {}));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function startStubServerWithStatus(statusCode: number, body: object): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.writeHead(statusCode);
      res.end(JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("checkRagGate: inactive when AGENTIC_RAG is unset", async () => {
  const prev = process.env.AGENTIC_RAG;
  delete process.env.AGENTIC_RAG;
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev" });
    assert.equal(result.active, false);
    assert.match(result.reason, /AGENTIC_RAG/);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
  }
});

test("checkRagGate: inactive when AGENTIC_RAG=0", async () => {
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "0";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev" });
    assert.equal(result.active, false);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
  }
});

test("checkRagGate: active when AGENTIC_RAG=1 and sidecar is healthy", async () => {
  const { server, url } = await startStubServer(() => ({
    status: "ok",
    contract_version: 1,
    collection: "lsfera_agentic-dev__bge-m3__1024",
  }));
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "1";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev", ragBaseUrl: url });
    assert.deepEqual(result, { active: true, reason: "ok" });
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
    server.close();
  }
});

test("checkRagGate: inactive when sidecar is unreachable", async () => {
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "1";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev", ragBaseUrl: "http://127.0.0.1:1" });
    assert.equal(result.active, false);
    assert.match(result.reason, /health check failed/);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
  }
});

test("checkRagGate: inactive when health returns wrong contract_version", async () => {
  const { server, url } = await startStubServer(() => ({
    status: "ok",
    contract_version: 2,
    collection: "lsfera_agentic-dev__bge-m3__1024",
  }));
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "1";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev", ragBaseUrl: url });
    assert.equal(result.active, false);
    assert.match(result.reason, /contract_version/);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
    server.close();
  }
});

test("checkRagGate: inactive when collection is null", async () => {
  const { server, url } = await startStubServer(() => ({
    status: "ok",
    contract_version: 1,
    collection: null,
  }));
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "1";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev", ragBaseUrl: url });
    assert.equal(result.active, false);
    assert.match(result.reason, /collection/);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
    server.close();
  }
});

test("checkRagGate: inactive when collection is for another project", async () => {
  const { server, url } = await startStubServer(() => ({
    status: "ok",
    contract_version: 1,
    collection: "other_project__bge-m3__1024",
  }));
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "1";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev", ragBaseUrl: url });
    assert.equal(result.active, false);
    assert.match(result.reason, /does not begin with/);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
    server.close();
  }
});

test("checkRagGate: inactive when health returns non-200", async () => {
  const { server, url } = await startStubServerWithStatus(500, { error: "internal" });
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "1";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev", ragBaseUrl: url });
    assert.equal(result.active, false);
    assert.match(result.reason, /HTTP 500/);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
    server.close();
  }
});

test("checkRagGate: inactive when health response is malformed JSON (string body)", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("not json at all");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const prev = process.env.AGENTIC_RAG;
  process.env.AGENTIC_RAG = "1";
  try {
    const result = await checkRagGate({ repoSlug: "lsfera/agentic-dev", ragBaseUrl: url });
    assert.equal(result.active, false);
    assert.match(result.reason, /health check failed/);
  } finally {
    if (prev === undefined) delete process.env.AGENTIC_RAG;
    else process.env.AGENTIC_RAG = prev;
    server.close();
  }
});

// ─── reindexRag (stub HTTP server) ────────────────────────────────────────────

function startReindexStub(statusCode: number, body: object = {}): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.writeHead(statusCode);
      res.end(JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("reindexRag: 202 → ok", async () => {
  const { server, url } = await startReindexStub(202, { job: "j1", from_sha: null, to_sha: "abc" });
  try {
    const result = await reindexRag({ ragBaseUrl: url });
    assert.deepEqual(result, { ok: true });
  } finally {
    server.close();
  }
});

test("reindexRag: 409 (job already running) → ok (treated as success)", async () => {
  const { server, url } = await startReindexStub(409, { error: "job already running", job: "j1" });
  try {
    const result = await reindexRag({ ragBaseUrl: url });
    assert.deepEqual(result, { ok: true });
  } finally {
    server.close();
  }
});

test("reindexRag: 500 → not ok with reason", async () => {
  const { server, url } = await startReindexStub(500, { error: "internal" });
  try {
    const result = await reindexRag({ ragBaseUrl: url });
    assert.equal(result.ok, false);
    assert.ok("reason" in result && typeof result.reason === "string");
    assert.match(result.reason, /HTTP 500/);
  } finally {
    server.close();
  }
});

test("reindexRag: 400 (bad ref) → not ok with reason", async () => {
  const { server, url } = await startReindexStub(400, { error: "bad ref" });
  try {
    const result = await reindexRag({ ragBaseUrl: url });
    assert.equal(result.ok, false);
    assert.match((result as { ok: false; reason: string }).reason, /HTTP 400/);
  } finally {
    server.close();
  }
});

test("reindexRag: unreachable sidecar → not ok with reason (never throws)", async () => {
  const result = await reindexRag({ ragBaseUrl: "http://127.0.0.1:1" });
  assert.equal(result.ok, false);
  assert.match((result as { ok: false; reason: string }).reason, /reindex request failed/);
});

test("reindexRag: sends POST to /reindex", async () => {
  let capturedMethod = "";
  let capturedPath = "";
  const server = createServer((req, res) => {
    capturedMethod = req.method ?? "";
    capturedPath = req.url ?? "";
    res.writeHead(202);
    res.end(JSON.stringify({ job: "j1", from_sha: null, to_sha: "abc" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await reindexRag({ ragBaseUrl: url });
    assert.equal(capturedMethod, "POST");
    assert.equal(capturedPath, "/reindex");
  } finally {
    server.close();
  }
});
