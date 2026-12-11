/**
 * Admin-to-Agent Approval-Based Impersonation Tests.
 * Runs the real Express app with in-memory model stubs (no external DB needed).
 * Run with: npm test
 */
process.env.JWT_SECRET = "test-secret";
process.env.FIREBASE_PROJECT_ID ||= "test";
process.env.FIREBASE_CLIENT_EMAIL ||= "test@test.iam.gserviceaccount.com";
process.env.FIREBASE_PRIVATE_KEY ||= "x";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const app = require("../api/server");
const USER = require("../module/userSchema");
const TICKET = require("../module/ticketSchema");
const IMPERSONATION_REQUEST = require("../module/impersonationRequestSchema");
const IMPERSONATION_SESSION = require("../module/impersonationSessionSchema");
const IMPERSONATION_AUDIT_LOG = require("../module/impersonationAuditLogSchema");
const NOTIFICATION = require("../module/notificationSchema");

const ADMIN_ID = "64a000000000000000000001";
const AGENT1_ID = "64a000000000000000000002";
const AGENT2_ID = "64a000000000000000000003";
const CUSTOMER_ID = "64a000000000000000000004";

const users = {
  [ADMIN_ID]: {
    _id: ADMIN_ID,
    Name: "Siddharth Kumar",
    Email: "admin@bitmax.test",
    Role: "admin",
    Status: true,
    PasswordHash: "$2b$10$secretHashShouldNeverLeak",
  },
  [AGENT1_ID]: {
    _id: AGENT1_ID,
    Name: "Rahul Sharma",
    Email: "rahul@bitmax.test",
    Role: "supportAgent",
    Status: true,
    PasswordHash: "$2b$10$agentSecretHashNeverLeak",
  },
  [AGENT2_ID]: {
    _id: AGENT2_ID,
    Name: "Priya Verma",
    Email: "priya@bitmax.test",
    Role: "supportAgent",
    Status: true,
    PasswordHash: "$2b$10$agent2SecretHashNeverLeak",
  },
  [CUSTOMER_ID]: {
    _id: CUSTOMER_ID,
    Name: "Asha Patel",
    Email: "asha@bitmax.test",
    Role: "customer",
    Status: true,
    PasswordHash: "$2b$10$customerSecretHash",
  },
};

const makeCookie = (id) => `token=${jwt.sign({ id }, process.env.JWT_SECRET)}`;
const ADMIN_COOKIE = makeCookie(ADMIN_ID);
const AGENT1_COOKIE = makeCookie(AGENT1_ID);
const AGENT2_COOKIE = makeCookie(AGENT2_ID);
const CUSTOMER_COOKIE = makeCookie(CUSTOMER_ID);

let requestsStore = [];
let sessionsStore = [];
let auditStore = [];
let notificationsStore = [];

function oid() {
  return new mongoose.Types.ObjectId().toHexString();
}

function matchesFilter(doc, filter = {}) {
  for (const [k, v] of Object.entries(filter)) {
    if (k === "$or") {
      if (!v.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const dv = doc[k];
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      if ("$in" in v) {
        const list = v.$in.map((x) => String(x));
        if (!list.includes(String(dv))) return false;
      } else if ("$ne" in v) {
        if (String(dv) === String(v.$ne)) return false;
      } else if ("$lte" in v) {
        if (!(new Date(dv).getTime() <= new Date(v.$lte).getTime())) return false;
      } else if ("$gt" in v) {
        if (!(new Date(dv).getTime() > new Date(v.$gt).getTime())) return false;
      } else if ("$regex" in v) {
        const re = new RegExp(v.$regex, v.$options || "");
        if (!re.test(String(dv || ""))) return false;
      } else {
        if (String(dv) !== String(v)) return false;
      }
    } else {
      if (String(dv) !== String(v)) return false;
    }
  }
  return true;
}

function makeQuery(arr, initialFilter = {}) {
  let items = arr.filter((d) => matchesFilter(d, initialFilter));
  let sortObj = null;
  let limitNum = null;
  const q = {
    sort(s) {
      sortObj = s;
      return q;
    },
    limit(n) {
      limitNum = n;
      return q;
    },
    select() {
      return q;
    },
    lean() {
      return q;
    },
    then(resolve, reject) {
      try {
        let res = items.map((d) => structuredClone(d));
        if (sortObj) {
          const [[field, dir]] = Object.entries(sortObj);
          res.sort((a, b) => {
            const av = new Date(a[field] || 0).getTime() || 0;
            const bv = new Date(b[field] || 0).getTime() || 0;
            return dir >= 0 ? av - bv : bv - av;
          });
        }
        if (limitNum != null) res = res.slice(0, limitNum);
        resolve(res);
      } catch (e) {
        reject(e);
      }
    },
  };
  return q;
}

function wrapDoc(store, doc) {
  return Object.assign(doc, {
    async save() {
      const idx = store.findIndex((x) => String(x._id) === String(this._id));
      const { save: _omit, ...plain } = this;
      if (idx >= 0) store[idx] = structuredClone(plain);
      return this;
    },
  });
}

function makeFindOneQuery(store, filter) {
  const found = store.find((d) => matchesFilter(d, filter)) || null;
  const q = {
    select() {
      return q;
    },
    lean() {
      return q;
    },
    then(resolve) {
      resolve(found ? wrapDoc(store, structuredClone(found)) : null);
    },
  };
  return q;
}

const originals = {
  userFindById: USER.findById,
  ticketFind: TICKET.find,
  reqCreate: IMPERSONATION_REQUEST.create,
  reqFind: IMPERSONATION_REQUEST.find,
  reqFindOne: IMPERSONATION_REQUEST.findOne,
  reqFindById: IMPERSONATION_REQUEST.findById,
  reqFindOneAndUpdate: IMPERSONATION_REQUEST.findOneAndUpdate,
  reqFindByIdAndUpdate: IMPERSONATION_REQUEST.findByIdAndUpdate,
  reqAggregate: IMPERSONATION_REQUEST.aggregate,
  sessCreate: IMPERSONATION_SESSION.create,
  sessFind: IMPERSONATION_SESSION.find,
  sessFindOne: IMPERSONATION_SESSION.findOne,
  sessFindById: IMPERSONATION_SESSION.findById,
  sessFindOneAndUpdate: IMPERSONATION_SESSION.findOneAndUpdate,
  auditCreate: IMPERSONATION_AUDIT_LOG.create,
  auditFind: IMPERSONATION_AUDIT_LOG.find,
  notifCreate: NOTIFICATION.create,
  notifFind: NOTIFICATION.find,
  notifFindOneAndUpdate: NOTIFICATION.findOneAndUpdate,
  notifUpdateMany: NOTIFICATION.updateMany,
};

let server, base;

before(async () => {
  USER.findById = async (id) =>
    users[String(id)] ? structuredClone(users[String(id)]) : null;

  TICKET.find = () => {
    const query = {
      populate() {
        return query;
      },
      sort: async () => [
        {
          _id: "64a000000000000000000099",
          TicketNumber: "TKT-101",
          Subject: "Email bounce issue",
          Status: "open",
          Priority: "high",
          AssignedTo: AGENT1_ID,
        },
      ],
    };
    return query;
  };

  IMPERSONATION_REQUEST.create = async (data) => {
    const doc = {
      _id: oid(),
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    requestsStore.push(doc);
    return wrapDoc(requestsStore, structuredClone(doc));
  };
  IMPERSONATION_REQUEST.find = (f) => makeQuery(requestsStore, f);
  IMPERSONATION_REQUEST.findOne = (f) => makeFindOneQuery(requestsStore, f);
  IMPERSONATION_REQUEST.findById = (id) =>
    makeFindOneQuery(requestsStore, { _id: id });
  IMPERSONATION_REQUEST.findOneAndUpdate = async (filter, update) => {
    const idx = requestsStore.findIndex((d) => matchesFilter(d, filter));
    if (idx < 0) return null;
    Object.assign(requestsStore[idx], update.$set || {}, {
      updatedAt: new Date(),
    });
    return wrapDoc(requestsStore, structuredClone(requestsStore[idx]));
  };
  IMPERSONATION_REQUEST.findByIdAndUpdate = async (id, update) => {
    const idx = requestsStore.findIndex((d) => String(d._id) === String(id));
    if (idx < 0) return null;
    Object.assign(requestsStore[idx], update.$set || {}, {
      updatedAt: new Date(),
    });
    return wrapDoc(requestsStore, structuredClone(requestsStore[idx]));
  };
  IMPERSONATION_REQUEST.aggregate = async () => {
    const counts = new Map();
    for (const r of requestsStore) {
      counts.set(r.Status, (counts.get(r.Status) || 0) + 1);
    }
    return [...counts.entries()].map(([_id, count]) => ({ _id, count }));
  };

  IMPERSONATION_SESSION.create = async (data) => {
    const doc = {
      _id: oid(),
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    sessionsStore.push(doc);
    return wrapDoc(sessionsStore, structuredClone(doc));
  };
  IMPERSONATION_SESSION.find = (f) => makeQuery(sessionsStore, f);
  IMPERSONATION_SESSION.findOne = (f) => makeFindOneQuery(sessionsStore, f);
  IMPERSONATION_SESSION.findById = (id) =>
    makeFindOneQuery(sessionsStore, { _id: id });
  IMPERSONATION_SESSION.findOneAndUpdate = async (filter, update) => {
    const idx = sessionsStore.findIndex((d) => matchesFilter(d, filter));
    if (idx < 0) return null;
    Object.assign(sessionsStore[idx], update.$set || {}, {
      updatedAt: new Date(),
    });
    return wrapDoc(sessionsStore, structuredClone(sessionsStore[idx]));
  };

  IMPERSONATION_AUDIT_LOG.create = async (data) => {
    const doc = { _id: oid(), ...data };
    auditStore.push(doc);
    return structuredClone(doc);
  };
  IMPERSONATION_AUDIT_LOG.find = (f) => makeQuery(auditStore, f);

  NOTIFICATION.create = async (data) => {
    const doc = {
      _id: oid(),
      IsRead: false,
      ReadAt: null,
      createdAt: new Date(),
      ...data,
    };
    notificationsStore.push(doc);
    return structuredClone(doc);
  };
  NOTIFICATION.find = (f) => makeQuery(notificationsStore, f);
  NOTIFICATION.findOneAndUpdate = async (filter, update) => {
    const idx = notificationsStore.findIndex((d) => matchesFilter(d, filter));
    if (idx < 0) return null;
    Object.assign(notificationsStore[idx], update.$set || {});
    return structuredClone(notificationsStore[idx]);
  };
  NOTIFICATION.updateMany = async (filter, update) => {
    for (const d of notificationsStore) {
      if (matchesFilter(d, filter)) Object.assign(d, update.$set || {});
    }
    return { acknowledged: true };
  };

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  USER.findById = originals.userFindById;
  TICKET.find = originals.ticketFind;
  IMPERSONATION_REQUEST.create = originals.reqCreate;
  IMPERSONATION_REQUEST.find = originals.reqFind;
  IMPERSONATION_REQUEST.findOne = originals.reqFindOne;
  IMPERSONATION_REQUEST.findById = originals.reqFindById;
  IMPERSONATION_REQUEST.findOneAndUpdate = originals.reqFindOneAndUpdate;
  IMPERSONATION_REQUEST.findByIdAndUpdate = originals.reqFindByIdAndUpdate;
  IMPERSONATION_REQUEST.aggregate = originals.reqAggregate;
  IMPERSONATION_SESSION.create = originals.sessCreate;
  IMPERSONATION_SESSION.find = originals.sessFind;
  IMPERSONATION_SESSION.findOne = originals.sessFindOne;
  IMPERSONATION_SESSION.findById = originals.sessFindById;
  IMPERSONATION_SESSION.findOneAndUpdate = originals.sessFindOneAndUpdate;
  IMPERSONATION_AUDIT_LOG.create = originals.auditCreate;
  IMPERSONATION_AUDIT_LOG.find = originals.auditFind;
  NOTIFICATION.create = originals.notifCreate;
  NOTIFICATION.find = originals.notifFind;
  NOTIFICATION.findOneAndUpdate = originals.notifFindOneAndUpdate;
  NOTIFICATION.updateMany = originals.notifUpdateMany;
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  requestsStore = [];
  sessionsStore = [];
  auditStore = [];
  notificationsStore = [];
});

async function api(method, path, body, cookie) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const data = await res.json();
  return { status: res.status, data, setCookies };
}

function extractCookiePair(setCookies, name) {
  const match = setCookies.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(";")[0] : null;
}

test("1-4: Admin requests access, prevents duplicates, Agent receives notification, unauthorized users blocked, and Agent rejects", async () => {
  // Unauthorized users cannot request access
  const unauth = await api("POST", "/api/impersonation/request", {
    agentId: AGENT1_ID,
    reason: "Test",
  });
  assert.equal(unauth.status, 401);

  const cust = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT1_ID, reason: "Test" },
    CUSTOMER_COOKIE
  );
  assert.equal(cust.status, 403);

  const agentReq = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT2_ID, reason: "Test" },
    AGENT1_COOKIE
  );
  assert.equal(agentReq.status, 403);

  // Admin sends valid request
  const created = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT1_ID, reason: "Need to investigate a ticket assignment issue" },
    ADMIN_COOKIE
  );
  assert.equal(created.status, 201);
  const requestId = created.data.request._id;

  // Duplicate active request prevented
  const dup = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT1_ID, reason: "Duplicate request" },
    ADMIN_COOKIE
  );
  assert.equal(dup.status, 409);

  // Agent1 receives in-app notification & sees pending request
  const agentNotifs = await api("GET", "/api/notifications", undefined, AGENT1_COOKIE);
  assert.equal(agentNotifs.status, 200);
  assert.equal(agentNotifs.data.unreadCount, 1);
  assert.equal(agentNotifs.data.notifications[0].Type, "IMPERSONATION_REQUEST_RECEIVED");

  const agentPending = await api(
    "GET",
    "/api/impersonation/agent/requests",
    undefined,
    AGENT1_COOKIE
  );
  assert.equal(agentPending.status, 200);
  assert.equal(agentPending.data.pendingRequests.length, 1);

  // Another agent cannot accept/reject Agent1's request
  const otherAgentRespond = await api(
    "POST",
    `/api/impersonation/requests/${requestId}/respond`,
    { action: "accept" },
    AGENT2_COOKIE
  );
  assert.equal(otherAgentRespond.status, 403);

  // Agent1 rejects request
  const rejectRes = await api(
    "POST",
    `/api/impersonation/requests/${requestId}/respond`,
    { action: "reject" },
    AGENT1_COOKIE
  );
  assert.equal(rejectRes.status, 200);
  assert.equal(rejectRes.data.request.Status, "rejected");

  // Admin receives rejection notification
  const adminNotifs = await api("GET", "/api/notifications", undefined, ADMIN_COOKIE);
  assert.equal(adminNotifs.data.notifications[0].Type, "IMPERSONATION_REQUEST_REJECTED");
});

test("5-8 & 12: Agent accepts, Admin switches automatically, survives refresh, sensitive actions blocked, Admin exits and token cannot be reused", async () => {
  const created = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT1_ID, reason: "Investigate queue visibility" },
    ADMIN_COOKIE
  );
  const requestId = created.data.request._id;

  // Agent accepts
  const accepted = await api(
    "POST",
    `/api/impersonation/requests/${requestId}/respond`,
    { action: "accept" },
    AGENT1_COOKIE
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.request.Status, "approved");

  // Admin activates session (auto-switch)
  const activated = await api(
    "POST",
    `/api/impersonation/sessions/${requestId}/activate`,
    {},
    ADMIN_COOKIE
  );
  assert.equal(activated.status, 200);
  assert.equal(activated.data.user.Name, "Rahul Sharma");
  assert.equal(activated.data.user.PasswordHash, undefined);

  const impCookie = extractCookiePair(activated.setCookies, "impersonationToken");
  assert.ok(impCookie, "impersonationToken HttpOnly cookie must be set");
  assert.ok(
    activated.setCookies.some((c) => c.startsWith("impersonationToken=") && /HttpOnly/i.test(c))
  );

  // Token reuse prevented: activating same request again fails
  const secondActivate = await api(
    "POST",
    `/api/impersonation/sessions/${requestId}/activate`,
    {},
    ADMIN_COOKIE
  );
  assert.equal(secondActivate.status, 409);

  const combinedCookie = `${ADMIN_COOKIE}; ${impCookie}`;

  // Refresh survival: GET /api/impersonation/session returns active impersonation state
  const sessionCheck = await api("GET", "/api/impersonation/session", undefined, combinedCookie);
  assert.equal(sessionCheck.status, 200);
  assert.equal(sessionCheck.data.isImpersonating, true);
  assert.equal(sessionCheck.data.user.Name, "Rahul Sharma");
  assert.equal(sessionCheck.data.admin.Name, "Siddharth Kumar");

  // Can navigate agent routes (tickets + profile)
  const ticketsRes = await api("GET", "/api/agent/tickets", undefined, combinedCookie);
  assert.equal(ticketsRes.status, 200);
  assert.equal(ticketsRes.data.tickets.length, 1);

  // Restricted sensitive actions are blocked (403) during impersonation
  const pwdBlock = await api(
    "PATCH",
    "/api/users/profile/password/change",
    { currentPassword: "x", newPassword: "NewPassword123!" },
    combinedCookie
  );
  assert.equal(pwdBlock.status, 403);

  const emailBlock = await api(
    "POST",
    "/api/users/profile/email/change-request",
    { newEmail: "hack@test.com", password: "x" },
    combinedCookie
  );
  assert.equal(emailBlock.status, 403);

  const roleBlock = await api(
    "POST",
    `/api/admin/makeAgent/${CUSTOMER_ID}`,
    {},
    combinedCookie
  );
  assert.equal(roleBlock.status, 403);

  const impChainBlock = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT2_ID, reason: "Pivot" },
    combinedCookie
  );
  assert.equal(impChainBlock.status, 403);

  const themeBlock = await api("PUT", "/api/admin/theme", {}, combinedCookie);
  assert.equal(themeBlock.status, 403);

  // Exit Agent View restores Admin session
  const exitRes = await api("POST", "/api/impersonation/exit", {}, combinedCookie);
  assert.equal(exitRes.status, 200);
  assert.equal(exitRes.data.user.Role, "admin");

  // Replaying old impersonation cookie fails with IMPERSONATION_ENDED
  const replayRes = await api("GET", "/api/agent/tickets", undefined, combinedCookie);
  assert.equal(replayRes.status, 401);
  assert.equal(replayRes.data.impersonationEnded, true);

  // Audit logs record entire timeline & blocked actions
  const logsRes = await api("GET", "/api/impersonation/audit-logs", undefined, ADMIN_COOKIE);
  assert.equal(logsRes.status, 200);
  assert.equal(logsRes.data.records.length, 1);
  const timelineTypes = logsRes.data.records[0].timeline.map((e) => e.EventType);
  assert.ok(timelineTypes.includes("request_created"));
  assert.ok(timelineTypes.includes("request_approved"));
  assert.ok(timelineTypes.includes("session_started"));
  assert.ok(timelineTypes.includes("sensitive_action_blocked"));
  assert.ok(timelineTypes.includes("session_ended"));
});

test("9-11: Agent revokes active session, 15-min timeout expires session, and Admin logout terminates active session", async () => {
  // --- Case A: Agent revokes active session ---
  const req1 = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT1_ID, reason: "Check ticket SLA" },
    ADMIN_COOKIE
  );
  const req1Id = req1.data.request._id;
  await api(
    "POST",
    `/api/impersonation/requests/${req1Id}/respond`,
    { action: "accept" },
    AGENT1_COOKIE
  );
  const act1 = await api(
    "POST",
    `/api/impersonation/sessions/${req1Id}/activate`,
    {},
    ADMIN_COOKIE
  );
  const impCookie1 = extractCookiePair(act1.setCookies, "impersonationToken");
  const sessionId1 = act1.data.session._id;

  const revokeRes = await api(
    "POST",
    `/api/impersonation/sessions/${sessionId1}/revoke`,
    {},
    AGENT1_COOKIE
  );
  assert.equal(revokeRes.status, 200);
  assert.equal(revokeRes.data.session.Status, "revoked");

  const afterRevoke = await api(
    "GET",
    "/api/agent/tickets",
    undefined,
    `${ADMIN_COOKIE}; ${impCookie1}`
  );
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.data.endReason, "agent_revoked");

  const sessionRecover = await api(
    "GET",
    "/api/impersonation/session",
    undefined,
    `${ADMIN_COOKIE}; ${impCookie1}`
  );
  assert.equal(sessionRecover.status, 200);
  assert.equal(sessionRecover.data.isImpersonating, false);
  assert.equal(sessionRecover.data.impersonationEnded, true);
  assert.equal(sessionRecover.data.user.Role, "admin");

  // --- Case B: 15-minute expiration terminates access automatically ---
  const req2 = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT1_ID, reason: "Check timeout" },
    ADMIN_COOKIE
  );
  const req2Id = req2.data.request._id;
  await api(
    "POST",
    `/api/impersonation/requests/${req2Id}/respond`,
    { action: "accept" },
    AGENT1_COOKIE
  );
  const act2 = await api(
    "POST",
    `/api/impersonation/sessions/${req2Id}/activate`,
    {},
    ADMIN_COOKIE
  );
  const impCookie2 = extractCookiePair(act2.setCookies, "impersonationToken");
  // Simulate 15 minutes passing
  const s2 = sessionsStore.find((s) => String(s._id) === String(act2.data.session._id));
  s2.ExpiresAt = new Date(Date.now() - 1000);

  const expiredCall = await api(
    "GET",
    "/api/agent/tickets",
    undefined,
    `${ADMIN_COOKIE}; ${impCookie2}`
  );
  assert.equal(expiredCall.status, 401);
  assert.equal(expiredCall.data.endReason, "expired");
  assert.equal(s2.Status, "expired");

  // --- Case C: Admin logout terminates active session ---
  const req3 = await api(
    "POST",
    "/api/impersonation/request",
    { agentId: AGENT1_ID, reason: "Check logout cleanup" },
    ADMIN_COOKIE
  );
  const req3Id = req3.data.request._id;
  await api(
    "POST",
    `/api/impersonation/requests/${req3Id}/respond`,
    { action: "accept" },
    AGENT1_COOKIE
  );
  const act3 = await api(
    "POST",
    `/api/impersonation/sessions/${req3Id}/activate`,
    {},
    ADMIN_COOKIE
  );
  const impCookie3 = extractCookiePair(act3.setCookies, "impersonationToken");

  const logoutRes = await api(
    "POST",
    "/api/auth/logout",
    {},
    `${ADMIN_COOKIE}; ${impCookie3}`
  );
  assert.equal(logoutRes.status, 200);
  const s3 = sessionsStore.find((s) => String(s._id) === String(act3.data.session._id));
  assert.equal(s3.Status, "ended");
  assert.equal(s3.EndReason, "admin_logout");
});

test("Audit log schema blocks updates and deletes", async () => {
  assert.throws(() => {
    IMPERSONATION_AUDIT_LOG.schema.s.hooks._pres.get("updateOne")[0].fn();
  }, /immutable/);
});
