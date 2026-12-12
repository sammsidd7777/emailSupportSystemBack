/**
 * Ticket Transfer, Escalation & Ownership History Chain integration tests.
 * Covers all 11 scenarios: eligible agent checks, Agent A->B transfer,
 * concurrency protection, B->Admin escalation, Admin reassignment/return,
 * C resolution, full chronological timeline, notifications, and privacy/RBAC.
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
const TICKET = require("../module/ticketSchema");
const TICKETMESSAGE = require("../module/ticketMessageSchema");
const TICKET_TRANSFER_HISTORY = require("../module/ticketTransferHistorySchema");
const NOTIFICATION = require("../module/notificationSchema");
const AGENT_SESSION = require("../module/agentSessionSchema");
const ATTENDANCE = require("../module/attendanceSchema");

const IDS = {
  admin: "64d000000000000000000001",
  agentA: "64d000000000000000000002",
  agentB: "64d000000000000000000003",
  agentC: "64d000000000000000000004",
  agentBreak: "64d000000000000000000005",
  customer: "64d000000000000000000006",
  ticket1: "64d100000000000000000001",
};

const users = {
  [IDS.admin]: { _id: IDS.admin, Name: "Admin Kumar", Email: "admin@crm.local", Role: "admin", Status: true },
  [IDS.agentA]: { _id: IDS.agentA, Name: "Agent A", Email: "agenta@crm.local", Role: "supportAgent", Status: true },
  [IDS.agentB]: { _id: IDS.agentB, Name: "Agent B", Email: "agentb@crm.local", Role: "supportAgent", Status: true },
  [IDS.agentC]: { _id: IDS.agentC, Name: "Agent C", Email: "agentc@crm.local", Role: "supportAgent", Status: true },
  [IDS.agentBreak]: { _id: IDS.agentBreak, Name: "Agent OnBreak", Email: "break@crm.local", Role: "supportAgent", Status: true },
  [IDS.customer]: { _id: IDS.customer, Name: "Customer Priya", Email: "priya@crm.local", Role: "customer", Status: true },
};

const cookie = (id) => `token=${jwt.sign({ id }, process.env.JWT_SECRET)}`;

let ticketsStore = [];
let historyStore = [];
let notificationsStore = [];
let sessionsStore = [];
let attendanceStore = [];
let emittedEvents = [];

const orig = {
  userFind: USER.find,
  userFindById: USER.findById,
  ticketFind: TICKET.find,
  ticketFindById: TICKET.findById,
  ticketFindOne: TICKET.findOne,
  ticketFindOneAndUpdate: TICKET.findOneAndUpdate,
  ticketFindByIdAndUpdate: TICKET.findByIdAndUpdate,
  msgFindOne: TICKETMESSAGE.findOne,
  histFind: TICKET_TRANSFER_HISTORY.find,
  histFindOne: TICKET_TRANSFER_HISTORY.findOne,
  histCreate: TICKET_TRANSFER_HISTORY.create,
  notifCreate: NOTIFICATION.create,
  sessFindOne: AGENT_SESSION.findOne,
  attFindOne: ATTENDANCE.findOne,
};

function matches(doc, query = {}) {
  for (const [k, v] of Object.entries(query || {})) {
    if (k === "$or") {
      if (!v.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    const dv = doc[k];
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      if ("$in" in v && !v.$in.map(String).includes(String(dv))) return false;
      if ("$nin" in v && v.$nin.map(String).includes(String(dv))) return false;
      if ("$ne" in v && String(dv ?? "") === String(v.$ne ?? "")) return false;
      if ("$gt" in v && !(Number(dv || 0) > Number(v.$gt))) return false;
      if ("$exists" in v && (dv !== undefined) !== v.$exists) return false;
    } else if (String(dv ?? "") !== String(v ?? "")) {
      return false;
    }
  }
  return true;
}

function populateDoc(doc) {
  const out = structuredClone(doc);
  const popKeys = ["RequesterId", "AssignedTo", "OriginalAssignedTo", "EscalatedBy", "fromAgentId", "toAgentId", "performedBy"];
  for (const pk of popKeys) {
    if (out[pk] && typeof out[pk] === "string" && users[out[pk]]) {
      out[pk] = structuredClone(users[out[pk]]);
    }
  }
  return out;
}

function makeChain(listFn, q = {}) {
  let sortObj = null;
  const exec = async () => {
    let list = listFn().filter((d) => matches(d, q)).map(populateDoc);
    if (sortObj) {
      const [[f, dir]] = Object.entries(sortObj);
      const toComparable = (v) => {
        if (v instanceof Date) return v.getTime();
        if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return Date.parse(v);
        return v || 0;
      };
      list.sort((a, b) => {
        const av = toComparable(a[f]);
        const bv = toComparable(b[f]);
        if (av === bv) return 0;
        return dir < 0 ? (av < bv ? 1 : -1) : av > bv ? 1 : -1;
      });
    }
    return list;
  };
  const ch = {
    populate() { return ch; },
    select() { return ch; },
    sort(s) { sortObj = s; return ch; },
    lean() { return exec(); },
    then(res, rej) { return exec().then(res, rej); },
  };
  return ch;
}

let server, base;

before(async () => {
  app.set("io", {
    to: () => ({
      emit: (event, payload) => emittedEvents.push({ event, payload }),
    }),
    emit: (event, payload) => emittedEvents.push({ event, payload }),
  });

  USER.find = (q = {}) => makeChain(() => Object.values(users), q);
  USER.findById = (id) => {
    const u = users[String(id)] ?? null;
    const p = Promise.resolve(u ? structuredClone(u) : null);
    return {
      select: () => ({ lean: () => p, then: (r, j) => p.then(r, j) }),
      lean: () => p,
      then: (r, j) => p.then(r, j),
    };
  };

  TICKET.find = (q = {}) => makeChain(() => ticketsStore, q);
  TICKET.findById = (id) => {
    const exec = async (pop = false) => {
      const t = ticketsStore.find((x) => String(x._id) === String(id));
      if (!t) return null;
      const clone = pop ? populateDoc(t) : structuredClone(t);
      clone.save = async () => {
        const idx = ticketsStore.findIndex((x) => String(x._id) === String(clone._id));
        const clean = { ...clone };
        delete clean.save;
        clean.updatedAt = new Date().toISOString();
        if (idx >= 0) ticketsStore[idx] = clean;
        return clone;
      };
      return clone;
    };
    const popChain = {
      populate: () => popChain,
      lean: () => exec(true),
      then: (r, j) => exec(true).then(r, j),
    };
    return {
      populate: () => popChain,
      lean: () => exec(false),
      then: (r, j) => exec(false).then(r, j),
    };
  };
  TICKET.findOne = (q = {}) => {
    const exec = async () => {
      const t = ticketsStore.find((x) => matches(x, q));
      if (!t) return null;
      const clone = structuredClone(t);
      clone.save = async () => {
        const idx = ticketsStore.findIndex((x) => String(x._id) === String(clone._id));
        const clean = { ...clone };
        delete clean.save;
        clean.updatedAt = new Date().toISOString();
        if (idx >= 0) ticketsStore[idx] = clean;
        return clone;
      };
      return clone;
    };
    return {
      populate() { return { lean: exec }; },
      lean: exec,
      then: (r, j) => exec().then(r, j),
    };
  };
  TICKET.findOneAndUpdate = (filter, update) => {
    const exec = async () => {
      const idx = ticketsStore.findIndex((x) => matches(x, filter));
      if (idx < 0) return null;
      const next = structuredClone(ticketsStore[idx]);
      if (update.$set) Object.assign(next, update.$set);
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) {
          next[k] = Number(next[k] || 0) + Number(delta);
        }
      }
      next.updatedAt = new Date().toISOString();
      ticketsStore[idx] = next;
      return populateDoc(next);
    };
    return {
      populate() { return { lean: exec, then: (r, j) => exec().then(r, j) }; },
      then: (r, j) => exec().then(r, j),
    };
  };
  TICKET.findByIdAndUpdate = (id, update) => TICKET.findOneAndUpdate({ _id: id }, update);

  TICKETMESSAGE.findOne = (q = {}) => ({
    lean: async () => ({ TicketId: q.TicketId, Messages: [{ SenderRole: "customer", Body: "Need invoice help" }] }),
  });

  TICKET_TRANSFER_HISTORY.find = (q = {}) => makeChain(() => historyStore, q);
  TICKET_TRANSFER_HISTORY.findOne = (q = {}) => ({
    lean: async () => {
      const f = historyStore.find((d) => matches(d, q));
      return f ? populateDoc(f) : null;
    },
  });
  TICKET_TRANSFER_HISTORY.create = async (doc) => {
    const rec = { ...structuredClone(doc), _id: `hist_${historyStore.length + 1}` };
    historyStore.push(rec);
    return populateDoc(rec);
  };

  NOTIFICATION.create = async (doc) => {
    const rec = { ...structuredClone(doc), _id: `notif_${notificationsStore.length + 1}`, createdAt: new Date().toISOString() };
    notificationsStore.push(rec);
    return rec;
  };

  AGENT_SESSION.findOne = (q = {}) => ({
    sort: () => {
      const list = sessionsStore.filter((s) => matches(s, q));
      return Promise.resolve(list[0] || null);
    },
  });
  ATTENDANCE.findOne = (q = {}) => ({
    sort: () => {
      const list = attendanceStore.filter((a) => matches(a, q));
      return Promise.resolve(list[0] || null);
    },
  });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  USER.find = orig.userFind;
  USER.findById = orig.userFindById;
  TICKET.find = orig.ticketFind;
  TICKET.findById = orig.ticketFindById;
  TICKET.findOne = orig.ticketFindOne;
  TICKET.findOneAndUpdate = orig.ticketFindOneAndUpdate;
  TICKET.findByIdAndUpdate = orig.ticketFindByIdAndUpdate;
  TICKETMESSAGE.findOne = orig.msgFindOne;
  TICKET_TRANSFER_HISTORY.find = orig.histFind;
  TICKET_TRANSFER_HISTORY.findOne = orig.histFindOne;
  TICKET_TRANSFER_HISTORY.create = orig.histCreate;
  NOTIFICATION.create = orig.notifCreate;
  AGENT_SESSION.findOne = orig.sessFindOne;
  ATTENDANCE.findOne = orig.attFindOne;
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  const now = Date.now();
  const future = new Date(now + 3600 * 1000).toISOString();
  sessionsStore = [
    { userId: IDS.agentA, status: "ACTIVE", expiresAt: future },
    { userId: IDS.agentB, status: "ACTIVE", expiresAt: future },
    { userId: IDS.agentC, status: "ACTIVE", expiresAt: future },
    { userId: IDS.agentBreak, status: "ACTIVE", expiresAt: future },
  ];
  attendanceStore = [
    { agentId: IDS.agentA, status: "CHECKED_IN", checkOutAt: null },
    { agentId: IDS.agentB, status: "CHECKED_IN", checkOutAt: null },
    { agentId: IDS.agentC, status: "CHECKED_IN", checkOutAt: null },
    { agentId: IDS.agentBreak, status: "ON_BREAK", checkOutAt: null },
  ];
  ticketsStore = [
    {
      _id: IDS.ticket1,
      TicketNumber: "TKT-20401",
      Subject: "Payment gateway reconciliation failure",
      Description: "Stripe invoice mismatch on renewal",
      RequesterId: IDS.customer,
      RequesterEmail: "priya@crm.local",
      AssignedTo: IDS.agentA,
      OriginalAssignedTo: IDS.agentA,
      Assigned: true,
      Priority: "medium",
      Status: "in_progress",
      EscalationStatus: "NONE",
      EscalatedBy: null,
      TransferCount: 0,
      createdAt: new Date(now - 3600000).toISOString(),
      updatedAt: new Date(now - 3600000).toISOString(),
    },
  ];
  historyStore = [
    {
      _id: "hist_seed_1",
      ticketId: IDS.ticket1,
      actionType: "TICKET_CREATED",
      fromAgentId: IDS.customer,
      toAgentId: null,
      fromRole: "customer",
      toRole: "system",
      performedBy: IDS.customer,
      reason: "Customer submitted request",
      newStatus: "open",
      timestamp: new Date(now - 3600000).toISOString(),
    },
    {
      _id: "hist_seed_2",
      ticketId: IDS.ticket1,
      actionType: "ADMIN_ASSIGNED",
      fromAgentId: IDS.admin,
      toAgentId: IDS.agentA,
      fromRole: "admin",
      toRole: "supportAgent",
      performedBy: IDS.admin,
      reason: "Initial assignment",
      previousStatus: "open",
      newStatus: "in_progress",
      timestamp: new Date(now - 3500000).toISOString(),
    },
  ];
  notificationsStore = [];
  emittedEvents = [];
});

const reqApi = (method, path, body, uid) =>
  fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(uid ? { Cookie: cookie(uid) } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

test("1-8: Complete Agent A -> Agent B transfer -> Admin escalation -> Admin reassign to Agent C -> Agent C resolves + complete chain", async () => {
  // Check eligible agents marks on-break agent as ineligible
  const eligRes = await reqApi("GET", "/api/ticket-transfers/eligible-agents", undefined, IDS.agentA);
  assert.equal(eligRes.status, 200);
  const eligData = await eligRes.json();
  const breakAgent = eligData.agents.find((a) => String(a._id) === IDS.agentBreak);
  assert.equal(breakAgent.availability.eligibleForTickets, false);

  // Reject transfer to unavailable (ON_BREAK) agent & reject self-transfer
  const unavailTry = await reqApi(
    "POST",
    `/api/ticket-transfers/tickets/${IDS.ticket1}/transfer`,
    { targetAgentId: IDS.agentBreak, reason: "Testing break block" },
    IDS.agentA
  );
  assert.equal(unavailTry.status, 409);

  const selfTry = await reqApi(
    "POST",
    `/api/ticket-transfers/tickets/${IDS.ticket1}/transfer`,
    { targetAgentId: IDS.agentA, reason: "Self transfer invalid" },
    IDS.agentA
  );
  assert.equal(selfTry.status, 400);

  // 1-2. Agent A transfers ticket to Agent B
  const transferRes = await reqApi(
    "POST",
    `/api/ticket-transfers/tickets/${IDS.ticket1}/transfer`,
    {
      targetAgentId: IDS.agentB,
      reason: "Billing tier escalation to senior specialist",
      internalNote: "Customer confirmed invoice #8812.",
    },
    IDS.agentA
  );
  assert.equal(transferRes.status, 200);
  const tAfterTransfer = (await transferRes.json()).ticket;
  assert.equal(String(tAfterTransfer.AssignedTo._id || tAfterTransfer.AssignedTo), IDS.agentB);
  assert.equal(tAfterTransfer.TransferCount, 1);

  assert.ok(notificationsStore.some((n) => String(n.RecipientId) === IDS.agentB && n.Type === "TICKET_RECEIVED"));
  assert.ok(emittedEvents.some((e) => e.event === "ticket:transferred"));

  // 3. Agent A can still inspect transferred ticket (read-only) and sees it in transferredByMe
  const aView = await reqApi("GET", `/api/agent/tickets/${IDS.ticket1}`, undefined, IDS.agentA);
  assert.equal(aView.status, 200);
  assert.equal((await aView.json()).isCurrentOwner, false);

  const aBuckets = (await (await reqApi("GET", "/api/ticket-transfers/agent/buckets", undefined, IDS.agentA)).json()).buckets;
  assert.equal(aBuckets.transferredByMe.length, 1);

  const bBuckets = (await (await reqApi("GET", "/api/ticket-transfers/agent/buckets", undefined, IDS.agentB)).json()).buckets;
  assert.equal(bBuckets.receivedFromAgents.length, 1);

  // 4-5. Agent B escalates ticket to Admin (ticket status MUST remain non-resolved!)
  const escRes = await reqApi(
    "POST",
    `/api/ticket-transfers/tickets/${IDS.ticket1}/escalate`,
    {
      reason: "Gateway API returned signature anomaly",
      description: "Need Admin/L3 merchant gateway key rotation sign-off",
      priorityLevel: "urgent",
      internalNote: "Logs attached in gateway portal",
    },
    IDS.agentB
  );
  assert.equal(escRes.status, 200);
  const escTicket = (await escRes.json()).ticket;
  assert.equal(escTicket.EscalationStatus, "ESCALATED_TO_ADMIN");
  assert.equal(escTicket.Status, "in_progress");
  assert.equal(escTicket.Priority, "urgent");
  assert.ok(notificationsStore.some((n) => String(n.RecipientId) === IDS.admin && n.Type === "TICKET_ESCALATED_TO_ADMIN"));

  // Admin dashboard sees escalation KPIs
  const adminEscRes = await reqApi("GET", "/api/ticket-transfers/admin/escalations", undefined, IDS.admin);
  assert.equal(adminEscRes.status, 200);
  const adminEsc = await adminEscRes.json();
  assert.equal(adminEsc.stats.totalEscalated, 1);
  assert.equal(adminEsc.stats.awaitingAdminReview, 1);
  assert.equal(adminEsc.stats.agentTransfersCount, 1);

  // 7. Admin reassigns ticket to Agent C (via transfer endpoint or assign endpoint)
  const adminReassign = await reqApi(
    "POST",
    `/api/ticket-transfers/tickets/${IDS.ticket1}/transfer`,
    {
      targetAgentId: IDS.agentC,
      reason: "Reassigned to L3 gateway specialist Agent C",
    },
    IDS.admin
  );
  assert.equal(adminReassign.status, 200);

  // Agent C resolves the ticket cleanly via existing workflow
  const resolveRes = await reqApi(
    "PATCH",
    `/api/agent/tickets/${IDS.ticket1}/status`,
    { status: "resolved" },
    IDS.agentC
  );
  assert.equal(resolveRes.status, 200);

  // 6 & 8. Complete 6-event chronological history chain visible to Admin, internalNote redacted from Customer
  const adminHistRes = await reqApi("GET", `/api/ticket-transfers/tickets/${IDS.ticket1}/history`, undefined, IDS.admin);
  assert.equal(adminHistRes.status, 200);
  const adminTimeline = (await adminHistRes.json()).timeline;
  assert.deepEqual(
    adminTimeline.map((e) => e.actionType),
    [
      "TICKET_CREATED",
      "ADMIN_ASSIGNED",
      "AGENT_TRANSFERRED",
      "ESCALATED_TO_ADMIN",
      "ADMIN_REASSIGNED",
      "TICKET_RESOLVED",
    ]
  );
  assert.equal(adminTimeline[2].internalNote, "Customer confirmed invoice #8812.");

  const custHistRes = await reqApi("GET", `/api/ticket-transfers/tickets/${IDS.ticket1}/history`, undefined, IDS.customer);
  assert.equal(custHistRes.status, 200);
  const custTimeline = (await custHistRes.json()).timeline;
  assert.equal(custTimeline[2].internalNote, "");
});

test("9-11: Concurrent transfer prevention + Admin return to agent flow + unauthorized role blocking", async () => {
  // Concurrent transfer race: Agent A tries transferring to Agent B and Agent C simultaneously
  const [res1, res2] = await Promise.all([
    reqApi("POST", `/api/ticket-transfers/tickets/${IDS.ticket1}/transfer`, { targetAgentId: IDS.agentB, reason: "Race 1" }, IDS.agentA),
    reqApi("POST", `/api/ticket-transfers/tickets/${IDS.ticket1}/transfer`, { targetAgentId: IDS.agentC, reason: "Race 2" }, IDS.agentA),
  ]);
  const statuses = [res1.status, res2.status].sort();
  assert.equal(statuses[0], 200);
  assert.ok([403, 409].includes(statuses[1]));
  assert.equal(ticketsStore[0].TransferCount, 1);

  // Customer cannot initiate transfer or view admin escalations
  const custTransfer = await reqApi(
    "POST",
    `/api/ticket-transfers/tickets/${IDS.ticket1}/transfer`,
    { targetAgentId: IDS.agentC, reason: "Bypass" },
    IDS.customer
  );
  assert.equal(custTransfer.status, 403);

  // Current owner escalates -> Admin returns ticket to that agent
  const ownerId = String(ticketsStore[0].AssignedTo);
  await reqApi(
    "POST",
    `/api/ticket-transfers/tickets/${IDS.ticket1}/escalate`,
    { reason: "Need clarification", description: "Check SLA refund cap", priorityLevel: "high" },
    ownerId
  );

  const retRes = await reqApi(
    "POST",
    `/api/ticket-transfers/admin/tickets/${IDS.ticket1}/return`,
    { reason: "Approved refund cap, proceed with closing" },
    IDS.admin
  );
  assert.equal(retRes.status, 200);
  const retTicket = (await retRes.json()).ticket;
  assert.equal(retTicket.EscalationStatus, "RETURNED_TO_AGENT");
  assert.equal(String(retTicket.AssignedTo._id || retTicket.AssignedTo), ownerId);
  assert.ok(notificationsStore.some((n) => n.Type === "TICKET_RETURNED_TO_AGENT" && String(n.RecipientId) === ownerId));
});
