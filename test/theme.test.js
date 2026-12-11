/**
 * Theme endpoint tests.
 * Runs the real Express app. The User and Theme models are stubbed, so no database is needed.
 * Run with: npm test
 */
process.env.JWT_SECRET = "test-secret";
process.env.FIREBASE_PROJECT_ID ||= "test";
process.env.FIREBASE_CLIENT_EMAIL ||= "test@test.iam.gserviceaccount.com";
process.env.FIREBASE_PRIVATE_KEY ||= "x";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

const app = require("../api/server");
const USER = require("../module/userSchema");
const THEME = require("../module/themeSchema");
const { DEFAULT_THEME } = require("../utils/themeConfig");

// ---- stubs ---------------------------------------------------------------
const users = {
  "64a000000000000000000001": { _id: "64a000000000000000000001", Role: "admin" },
  "64a000000000000000000002": { _id: "64a000000000000000000002", Role: "customer" },
  "64a000000000000000000003": { _id: "64a000000000000000000003", Role: "supportAgent" },
};
const originalFindById = USER.findById;
let stored = null;
const originalFindOne = THEME.findOne;
const originalFindOneAndUpdate = THEME.findOneAndUpdate;

const token = (id) => `token=${jwt.sign({ id }, process.env.JWT_SECRET)}`;
const ADMIN = token("64a000000000000000000001");
const CUSTOMER = token("64a000000000000000000002");
const AGENT = token("64a000000000000000000003");

let server, base;

before(async () => {
  USER.findById = async (id) => users[String(id)] ?? null;

  THEME.findOne = () => ({ lean: async () => (stored ? structuredClone(stored) : null) });

  THEME.findOneAndUpdate = (_filter, update) => ({
    lean: async () => {
      const set = update.$set;
      stored = {
        _id: "theme-singleton",
        Mode: set.Mode,
        Roles: structuredClone(set.Roles),
        UpdatedBy: set.UpdatedBy,
        updatedAt: new Date("2026-12-11T09:00:00Z"),
      };
      return structuredClone(stored);
    },
  });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  USER.findById = originalFindById;
  THEME.findOne = originalFindOne;
  THEME.findOneAndUpdate = originalFindOneAndUpdate;
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  stored = null;
});

const put = (path, body, cookie) =>
  fetch(base + path, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const validBody = () => structuredClone(DEFAULT_THEME);

// ---- public read ---------------------------------------------------------
test("GET /api/theme is public and returns defaults before any save", async () => {
  const res = await fetch(`${base}/api/theme`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.mode, "light");
  assert.equal(body.roles.admin.light.primary, "#1f7a4d");
  assert.equal(body.roles.agent.light.primary, "#2563eb");
  assert.equal(body.roles.customer.light.primary, "#0d9488");
});

test("GET /api/theme works without any cookie (login page needs it)", async () => {
  const res = await fetch(`${base}/api/theme`, { headers: { Cookie: "" } });
  assert.equal(res.status, 200);
});

// ---- admin write: authentication and authorization -----------------------
test("PUT /api/admin/theme without a cookie is rejected (401)", async () => {
  const res = await put("/api/admin/theme", validBody());
  assert.equal(res.status, 401);
  assert.equal(stored, null);
});

test("PUT with a customer cookie is forbidden (403)", async () => {
  const res = await put("/api/admin/theme", validBody(), CUSTOMER);
  assert.equal(res.status, 403);
  assert.equal(stored, null);
});

test("PUT with a support agent cookie is forbidden (403)", async () => {
  const res = await put("/api/admin/theme", validBody(), AGENT);
  assert.equal(res.status, 403);
  assert.equal(stored, null);
});

test("PUT with a token for a user that no longer exists is rejected", async () => {
  const gone = token("64a0000000000000000000ff");
  const res = await put("/api/admin/theme", validBody(), gone);
  assert.equal(res.status, 401);
});

test("PUT with a forged token is rejected", async () => {
  const forged = `token=${jwt.sign({ id: "64a000000000000000000001" }, "wrong-secret")}`;
  const res = await put("/api/admin/theme", validBody(), forged);
  assert.notEqual(res.status, 200);
  assert.ok(res.status === 400 || res.status === 401);
  assert.equal(stored, null);
});

// ---- admin write: success and persistence --------------------------------
test("admin save persists, records UpdatedBy, and GET reflects it", async () => {
  const body = validBody();
  body.mode = "dark";
  body.roles.customer.light.primary = "#00A3A3";

  const res = await put("/api/admin/theme", body, ADMIN);
  assert.equal(res.status, 200);
  const saved = await res.json();
  assert.equal(saved.mode, "dark");
  assert.equal(saved.updatedBy, "64a000000000000000000001");
  assert.equal(saved.roles.customer.light.primary, "#00a3a3");

  const read = await (await fetch(`${base}/api/theme`)).json();
  assert.equal(read.mode, "dark");
  assert.equal(read.roles.customer.light.primary, "#00a3a3");
});

test("the frontend's save payload (mode + roles only) is accepted", async () => {
  // The frontend strips updatedAt and updatedBy before sending.
  const { mode, roles } = validBody();
  const res = await put("/api/admin/theme", { mode, roles }, ADMIN);
  assert.equal(res.status, 200);
});

// ---- validation ----------------------------------------------------------
test("rejects a bad hex color and names the field", async () => {
  const body = validBody();
  body.roles.agent.dark.accent = "blue";
  const res = await put("/api/admin/theme", body, ADMIN);
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(json.success, false);
  assert.match(json.message, /agent\.dark\.accent/);
  assert.equal(stored, null);
});

test("rejects updatedAt/updatedBy sent back from GET (the earlier save bug)", async () => {
  const body = { ...validBody(), updatedAt: null, updatedBy: null };
  const res = await put("/api/admin/theme", body, ADMIN);
  assert.equal(res.status, 400);
  assert.match((await res.json()).message, /updatedAt, updatedBy/);
});

test("rejects an unknown color field, a missing role, and a bad mode", async () => {
  const extraColor = validBody();
  extraColor.roles.admin.light.shadow = "#000000";
  assert.equal((await put("/api/admin/theme", extraColor, ADMIN)).status, 400);

  const missingRole = validBody();
  delete missingRole.roles.customer;
  assert.equal((await put("/api/admin/theme", missingRole, ADMIN)).status, 400);

  const badMode = { ...validBody(), mode: "neon" };
  assert.equal((await put("/api/admin/theme", badMode, ADMIN)).status, 400);

  assert.equal(stored, null);
});

test("malformed JSON from an admin is rejected by the error handler", async () => {
  const res = await put("/api/admin/theme", "{not json", ADMIN);
  assert.ok(res.status >= 400 && res.status < 500, `got ${res.status}`);
});
