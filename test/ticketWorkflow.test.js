/**
 * Ticket assignment & status workflow tests.
 * Tests Create -> Unassigned -> Assign -> Reassign -> In Progress -> Resolved -> Closed
 * and verifies counts across Admin, Agent 1, Agent 2, and Customer endpoints.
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
const TICKETMESSAGE = require("../module/ticketMessageSchema");
const AGENT_SESSION = require("../module/agentSessionSchema");
const ATTENDANCE = require("../module/attendanceSchema");

const ADMIN_ID = "64a000000000000000000011";
const AGENT1_ID = "64a000000000000000000012";
const AGENT2_ID = "64a000000000000000000013";
const CUSTOMER_ID = "64a000000000000000000014";

const users = {
  [ADMIN_ID]: { _id: ADMIN_ID, Name: "Admin", Email: "admin@test.local", Role: "admin", Status: true },
  [AGENT1_ID]: { _id: AGENT1_ID, Name: "Agent One", Email: "agent1@test.local", Role: "supportAgent", Status: true },
  [AGENT2_ID]: { _id: AGENT2_ID, Name: "Agent Two", Email: "agent2@test.local", Role: "supportAgent", Status: true },
  [CUSTOMER_ID]: { _id: CUSTOMER_ID, Name: "Cust", Email: "cust@test.local", Role: "customer", Status: true },
};

const makeCookie = (id) => `token=${jwt.sign({ id }, process.env.JWT_SECRET)}`;
const ADMIN_COOKIE = makeCookie(ADMIN_ID);
const AGENT1_COOKIE = makeCookie(AGENT1_ID);
const AGENT2_COOKIE = makeCookie(AGENT2_ID);
const CUSTOMER_COOKIE = makeCookie(CUSTOMER_ID);

let ticketsStore = [];
let messagesStore = [];
let seq = 10001;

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
      if ("$exists" in v) {
        const exists = dv !== undefined;
        if (exists !== v.$exists) return false;
      } else if ("$nin" in v) {
        if (v.$nin.map(String).includes(String(dv))) return false;
      } else if ("$in" in v) {
        if (!v.$in.map(String).includes(String(dv))) return false;
      } else {
        if (String(dv) !== String(v)) return false;
      }
    } else if (v === null) {
      if (dv !== null && dv !== undefined) return false;
    } else {
      if (String(dv) !== String(v)) return false;
    }
  }
  return true;
}

function populateDoc(doc) {
  const copy = structuredClone(doc);
  if (copy.AssignedTo && users[String(copy.AssignedTo)]) {
    copy.AssignedTo = structuredClone(users[String(copy.AssignedTo)]);
  }
  if (copy.RequesterId && users[String(copy.RequesterId)]) {
    copy.RequesterId = structuredClone(users[String(copy.RequesterId)]);
  }
  return copy;
}

function makeQuery(arr, filter = {}) {
  let items = arr.filter((d) => matchesFilter(d, filter));
  let pop = false;
  let sortObj = null;
  const q = {
    populate() {
      pop = true;
      return q;
    },
    sort(s) {
      sortObj = s;
      return q;
    },
    select() {
      return q;
    },
    lean() {
      return q;
    },
    then(resolve) {
      let res = items.map((d) => (pop ? populateDoc(d) : structuredClone(d)));
      if (sortObj) {
        const [[field, dir]] = Object.entries(sortObj);
        res.sort((a, b) => {
          const av = new Date(a[field] || 0).getTime() || 0;
          const bv = new Date(b[field] || 0).getTime() || 0;
          return dir >= 0 ? av - bv : bv - av;
        });
      }
      resolve(res);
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

function makeSingleQuery(store, filter) {
  const found = store.find((d) => matchesFilter(d, filter)) || null;
  let pop = false;
  const q = {
    populate() {
      pop = true;
      return q;
    },
    sort() {
      return q;
    },
    select() {
      return q;
    },
    lean() {
      return q;
    },
    then(resolve) {
      if (!found) return resolve(null);
      const val = pop ? populateDoc(found) : structuredClone(found);
      resolve(wrapDoc(store, val));
    },
  };
  return q;
}

const originals = {
  userFindById: USER.findById,
  userCount: USER.countDocuments,
  userFind: USER.find,
  ticketCount: TICKET.countDocuments,
  ticketCreate: TICKET.create,
  ticketFind: TICKET.find,
  ticketFindOne: TICKET.findOne,
  ticketFindById: TICKET.findById,
  ticketFindOneAndUpdate: TICKET.findOneAndUpdate,
  ticketUpdateMany: TICKET.updateMany,
  msgCreate: TICKETMESSAGE.create,
  msgFindOne: TICKETMESSAGE.findOne,
  sessionFindOne: AGENT_SESSION.findOne,
  attendanceFindOne: ATTENDANCE.findOne,
};

let server, base;

before(async () => {
  USER.findById = async (id) =>
    users[String(id)] ? structuredClone(users[String(id)]) : null;
  USER.countDocuments = async (f = {}) =>
    Object.values(users).filter((u) => matchesFilter(u, f)).length;
  USER.find = (f = {}) =>
    makeQuery(Object.values(users), f);

  TICKET.countDocuments = async () => ticketsStore.length;
  TICKET.create = async (data) => {
    const doc = {
      _id: oid(),
      ResolvedAt: null,
      ClosedAt: null,
      Assigned: false,
      ...data,
      TicketNumber: data.TicketNumber || `TKT-${seq++}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    ticketsStore.push(doc);
    return wrapDoc(ticketsStore, structuredClone(doc));
  };
  TICKET.find = (f = {}) => makeQuery(ticketsStore, f);
  TICKET.findOne = (f = {}) => makeSingleQuery(ticketsStore, f);
  TICKET.findById = (id) => makeSingleQuery(ticketsStore, { _id: id });
  TICKET.findOneAndUpdate = (filter, update) => {
    const idx = ticketsStore.findIndex((d) => matchesFilter(d, filter));
    const q = {
      populate() {
        return q;
      },
      then(resolve) {
        if (idx < 0) return resolve(null);
        Object.assign(ticketsStore[idx], update.$set || {}, { updatedAt: new Date() });
        resolve(populateDoc(ticketsStore[idx]));
      },
    };
    return q;
  };
  TICKET.updateMany = async (filter, update) => {
    let modifiedCount = 0;
    for (const d of ticketsStore) {
      if (matchesFilter(d, filter)) {
        Object.assign(d, update.$set || {}, { updatedAt: new Date() });
        modifiedCount++;
      }
    }
    return { modifiedCount };
  };

  TICKETMESSAGE.create = async (data) => {
    const doc = { _id: oid(), ...data, createdAt: new Date() };
    messagesStore.push(doc);
    return structuredClone(doc);
  };
  TICKETMESSAGE.findOne = (f = {}) => makeSingleQuery(messagesStore, f);

  AGENT_SESSION.findOne = ({ userId } = {}) => ({
    sort: async () =>
      [AGENT1_ID, AGENT2_ID].includes(String(userId))
        ? {
            _id: oid(),
            userId,
            sessionId: `sess-${userId}`,
            status: "ACTIVE",
            expiresAt: new Date(Date.now() + 3600 * 1000),
          }
        : null,
  });

  ATTENDANCE.findOne = ({ agentId } = {}) => ({
    sort: async () =>
      [AGENT1_ID, AGENT2_ID].includes(String(agentId))
        ? {
            _id: oid(),
            agentId,
            status: "CHECKED_IN",
            checkInAt: new Date(),
            checkOutAt: null,
          }
        : null,
  });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  USER.findById = originals.userFindById;
  USER.countDocuments = originals.userCount;
  USER.find = originals.userFind;
  TICKET.countDocuments = originals.ticketCount;
  TICKET.create = originals.ticketCreate;
  TICKET.find = originals.ticketFind;
  TICKET.findOne = originals.ticketFindOne;
  TICKET.findById = originals.ticketFindById;
  TICKET.findOneAndUpdate = originals.ticketFindOneAndUpdate;
  TICKET.updateMany = originals.ticketUpdateMany;
  TICKETMESSAGE.create = originals.msgCreate;
  TICKETMESSAGE.findOne = originals.msgFindOne;
  AGENT_SESSION.findOne = originals.sessionFindOne;
  ATTENDANCE.findOne = originals.attendanceFindOne;
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  ticketsStore = [];
  messagesStore = [];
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
  const data = await res.json();
  return { status: res.status, data };
}

test("Full lifecycle: create -> unassigned -> assign -> reassign -> in_progress -> resolved -> closed + accurate counts", async () => {
  // 1. Customer creates ticket (open & unassigned)
  const created = await api(
    "POST",
    "/api/tickets",
    { Subject: "DNS error", Description: "Cannot send mail", Priority: "high" },
    CUSTOMER_COOKIE
  );
  assert.equal(created.status, 201);
  const ticketId = created.data.ticket._id;
  assert.equal(created.data.ticket.Status, "open");

  // Appears in Admin & Agent unassigned lists
  const adminUnassigned = await api("GET", "/api/tickets/unassigned-tickets", undefined, ADMIN_COOKIE);
  assert.equal(adminUnassigned.status, 200);
  assert.equal(adminUnassigned.data.unassignedCount, 1);

  const agentUnassigned = await api("GET", "/api/agent/tickets/unassigned", undefined, AGENT1_COOKIE);
  assert.equal(agentUnassigned.status, 200);
  assert.equal(agentUnassigned.data.tickets.length, 1);

  // 2. Admin assigns to Agent 1
  const assigned = await api(
    "PATCH",
    `/api/tickets/${ticketId}/assign`,
    { agentId: AGENT1_ID },
    ADMIN_COOKIE
  );
  assert.equal(assigned.status, 200);
  assert.equal(assigned.data.ticket.Status, "in_progress");
  assert.equal(String(assigned.data.ticket.AssignedTo._id), AGENT1_ID);

  // Removed from unassigned, appears in Agent 1 queue
  const afterAssignUnassigned = await api("GET", "/api/tickets/unassigned-tickets", undefined, ADMIN_COOKIE);
  assert.equal(afterAssignUnassigned.data.unassignedCount, 0);

  const a1Queue = await api("GET", "/api/agent/tickets", undefined, AGENT1_COOKIE);
  assert.equal(a1Queue.status, 200);
  assert.equal(a1Queue.data.stats.total, 1);
  assert.equal(a1Queue.data.stats.progress, 1);

  // 3. Admin reassigns to Agent 2 -> removed from Agent 1, shown to Agent 2
  const reassigned = await api(
    "PATCH",
    `/api/tickets/${ticketId}/assign`,
    { agentId: AGENT2_ID },
    ADMIN_COOKIE
  );
  assert.equal(reassigned.status, 200);
  assert.equal(reassigned.data.ticket.AssignedTo.Name, "Agent Two");

  const a1After = await api("GET", "/api/agent/tickets", undefined, AGENT1_COOKIE);
  assert.equal(a1After.data.stats.total, 0);
  assert.equal(a1After.data.tickets.length, 0);

  const a2After = await api("GET", "/api/agent/tickets", undefined, AGENT2_COOKIE);
  assert.equal(a2After.data.stats.total, 1);
  assert.equal(a2After.data.stats.progress, 1);

  // 4. Agent 2 sets status to open -> in_progress -> resolved -> closed
  const toOpen = await api("PATCH", `/api/agent/tickets/${ticketId}/status`, { status: "open" }, AGENT2_COOKIE);
  assert.equal(toOpen.status, 200);
  assert.equal(toOpen.data.ticket.Status, "open");

  const toProgress = await api("PATCH", `/api/agent/tickets/${ticketId}/status`, { status: "in_progress" }, AGENT2_COOKIE);
  assert.equal(toProgress.status, 200);
  assert.equal(toProgress.data.ticket.Status, "in_progress");

  const toResolved = await api("PATCH", `/api/agent/tickets/${ticketId}/status`, { status: "resolved" }, AGENT2_COOKIE);
  assert.equal(toResolved.status, 200);
  assert.equal(toResolved.data.ticket.Status, "resolved");
  assert.ok(toResolved.data.ticket.ResolvedAt);

  // Admin dashboard strictly separates resolved vs closed
  const dashResolved = await api("GET", "/api/admin/dashboard", undefined, ADMIN_COOKIE);
  assert.equal(dashResolved.status, 200);
  assert.equal(dashResolved.data.stats.resolvedTickets, 1);
  assert.equal(dashResolved.data.stats.closedTickets, 0);
  assert.equal(dashResolved.data.stats.openTickets, 0);
  assert.equal(dashResolved.data.stats.pendingInProgress, 0);

  // Agent 2 closes ticket
  const toClosed = await api("PATCH", `/api/agent/tickets/${ticketId}/status`, { status: "closed" }, AGENT2_COOKIE);
  assert.equal(toClosed.status, 200);
  assert.equal(toClosed.data.ticket.Status, "closed");
  assert.ok(toClosed.data.ticket.ClosedAt);

  const dashClosed = await api("GET", "/api/admin/dashboard", undefined, ADMIN_COOKIE);
  assert.equal(dashClosed.data.stats.resolvedTickets, 0);
  assert.equal(dashClosed.data.stats.closedTickets, 1);

  const a2Closed = await api("GET", "/api/agent/tickets", undefined, AGENT2_COOKIE);
  assert.equal(a2Closed.data.stats.resolved, 0);
  assert.equal(a2Closed.data.stats.closed, 1);
  assert.equal(a2Closed.data.stats.open, 0);
  assert.equal(a2Closed.data.stats.progress, 0);
});

test("Agent claims unassigned ticket atomically and duplicate claim is rejected", async () => {
  const created = await api(
    "POST",
    "/api/tickets",
    { Subject: "Billing question", Description: "Invoice missing", Priority: "medium" },
    CUSTOMER_COOKIE
  );
  const ticketId = created.data.ticket._id;

  const claim1 = await api("PATCH", `/api/agent/tickets/${ticketId}/assign`, {}, AGENT1_COOKIE);
  assert.equal(claim1.status, 200);
  assert.equal(claim1.data.ticket.Status, "in_progress");

  const claim2 = await api("PATCH", `/api/agent/tickets/${ticketId}/assign`, {}, AGENT2_COOKIE);
  assert.equal(claim2.status, 409);
});
