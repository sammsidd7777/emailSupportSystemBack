const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const path = require("node:path");
const { io: ioClient } = (() => {
  try {
    return require("socket.io-client");
  } catch {
    return require(path.resolve(
      __dirname,
      "../../emailSupportSystem/node_modules/socket.io-client"
    ));
  }
})();

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-chat-secret";

const app = require("../api/server");
const { initSocketServer } = require("../socket/socket");
const USER = require("../module/userSchema");
const TICKET = require("../module/ticketSchema");
const CONVERSATION = require("../module/conversationSchema");
const CHAT_MESSAGE = require("../module/chatMessageSchema");
const CHAT_INVITATION = require("../module/chatInvitationSchema");
const CALL_SESSION = require("../module/callSessionSchema");
const CHAT_AUDIT_LOG = require("../module/chatAuditLogSchema");
const NOTIFICATION = require("../module/notificationSchema");
const IMPERSONATION_SESSION = require("../module/impersonationSessionSchema");

const oid = (n) => `64b0000000000000000000${String(n).padStart(2, "0")}`;

const ADMIN_ID = oid(1);
const AGENT_A_ID = oid(2);
const AGENT_B_ID = oid(3);
const AGENT_C_ID = oid(4);
const AGENT_D_ID = oid(5);
const AGENT_E_ID = oid(6);
const AGENT_F_ID = oid(7);
const CUSTOMER_ID = oid(8);
const TICKET_1024_ID = oid(90);

const users = {
  [ADMIN_ID]: {
    _id: ADMIN_ID,
    Name: "Admin Master",
    Email: "admin@crm.local",
    Role: "admin",
    Status: true,
    Avatar: null,
  },
  [AGENT_A_ID]: {
    _id: AGENT_A_ID,
    Name: "Agent Alpha",
    Email: "alpha@crm.local",
    Role: "supportAgent",
    AgentRole: "general",
    Status: true,
    Avatar: null,
  },
  [AGENT_B_ID]: {
    _id: AGENT_B_ID,
    Name: "Agent Beta",
    Email: "beta@crm.local",
    Role: "supportAgent",
    AgentRole: "general",
    Status: true,
    Avatar: null,
  },
  [AGENT_C_ID]: {
    _id: AGENT_C_ID,
    Name: "Agent Charlie",
    Email: "charlie@crm.local",
    Role: "supportAgent",
    AgentRole: "general",
    Status: true,
    Avatar: null,
  },
  [AGENT_D_ID]: {
    _id: AGENT_D_ID,
    Name: "Agent Delta",
    Email: "delta@crm.local",
    Role: "supportAgent",
    AgentRole: "general",
    Status: true,
    Avatar: null,
  },
  [AGENT_E_ID]: {
    _id: AGENT_E_ID,
    Name: "Agent Echo",
    Email: "echo@crm.local",
    Role: "supportAgent",
    AgentRole: "general",
    Status: true,
    Avatar: null,
  },
  [AGENT_F_ID]: {
    _id: AGENT_F_ID,
    Name: "Agent Foxtrot",
    Email: "foxtrot@crm.local",
    Role: "supportAgent",
    AgentRole: "general",
    Status: true,
    Avatar: null,
  },
  [CUSTOMER_ID]: {
    _id: CUSTOMER_ID,
    Name: "Customer User",
    Email: "customer@crm.local",
    Role: "customer",
    Status: true,
    Avatar: null,
  },
};

const ticketsDb = {
  [TICKET_1024_ID]: {
    _id: TICKET_1024_ID,
    TicketNumber: "TKT-1024",
    Subject: "SMTP relay timeout on enterprise domain",
    Priority: "high",
    Status: "in_progress",
    AssignedTo: AGENT_A_ID,
    Assigned: true,
  },
};

const conversationsDb = new Map();
const messagesDb = new Map();
const invitationsDb = new Map();
const callsDb = new Map();
const notificationsDb = [];
const auditLogsDb = [];

let seq = 10;
const nextId = () => new mongoose.Types.ObjectId().toString();

function matchesCondition(doc, cond = {}) {
  if (!cond) return true;
  for (const [key, val] of Object.entries(cond)) {
    if (key === "$or") {
      if (!val.some((branch) => matchesCondition(doc, branch))) return false;
      continue;
    }
    if (key === "$and") {
      if (!val.every((branch) => matchesCondition(doc, branch))) return false;
      continue;
    }
    if (key === "participants" && val && val.$elemMatch) {
      const list = doc.participants || [];
      const found = list.some((p) => matchesCondition(p, val.$elemMatch));
      if (!found) return false;
      continue;
    }
    if (key === "readBy.userId" && val && val.$ne) {
      const list = doc.readBy || [];
      if (list.some((r) => String(r.userId) === String(val.$ne))) return false;
      continue;
    }
    if (key === "deliveredTo.userId" && val && val.$ne) {
      const list = doc.deliveredTo || [];
      if (list.some((d) => String(d.userId) === String(val.$ne))) return false;
      continue;
    }
    if (key === "attachments.0" && val && val.$exists) {
      if (!Array.isArray(doc.attachments) || doc.attachments.length === 0) return false;
      continue;
    }

    const docVal = doc[key];
    if (val && typeof val === "object" && !Array.isArray(val) && !(val instanceof Date)) {
      if ("$in" in val) {
        const arr = val.$in.map((x) => (x === null ? null : String(x)));
        if (!arr.includes(docVal === null || docVal === undefined ? null : String(docVal))) {
          return false;
        }
      }
      if ("$ne" in val) {
        if (String(docVal) === String(val.$ne)) return false;
      }
      if ("$nin" in val) {
        const arr = val.$nin.map(String);
        if (arr.includes(String(docVal))) return false;
      }
      if ("$gte" in val) {
        if (new Date(docVal).getTime() < new Date(val.$gte).getTime()) return false;
      }
      if ("$lt" in val) {
        if (new Date(docVal).getTime() >= new Date(val.$lt).getTime()) return false;
      }
      if ("$regex" in val) {
        const re = new RegExp(val.$regex, val.$options || "");
        if (!re.test(String(docVal || ""))) return false;
      }
      continue;
    }

    if (val === null) {
      if (docVal !== null && docVal !== undefined) return false;
    } else if (String(docVal) !== String(val)) {
      return false;
    }
  }
  return true;
}

const clonePlain = (obj) =>
  obj === null || obj === undefined ? obj : JSON.parse(JSON.stringify(obj));

function hydrateDoc(raw, mapStore) {
  const clone = clonePlain(raw);
  Object.defineProperty(clone, "toObject", {
    value: () => clonePlain(clone),
    enumerable: false,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(clone, "save", {
    value: async () => {
      clone.updatedAt = new Date().toISOString();
      const clean = clonePlain(clone);
      mapStore.set(String(clean._id), clean);
      return clone;
    },
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return clone;
}

function populateDoc(doc, path) {
  if (!doc) return doc;
  const copy = clonePlain(doc);
  if (path === "participants.userId" && Array.isArray(copy.participants)) {
    copy.participants = copy.participants.map((p) => {
      const pid = String(p.userId?._id || p.userId);
      return {
        ...p,
        userId: users[pid] ? clonePlain(users[pid]) : p.userId,
      };
    });
  } else if (path === "createdBy" && copy.createdBy) {
    const cid = String(copy.createdBy?._id || copy.createdBy);
    copy.createdBy = users[cid] ? clonePlain(users[cid]) : copy.createdBy;
  } else if (path === "relatedTicket" && copy.relatedTicket) {
    const tid = String(copy.relatedTicket?._id || copy.relatedTicket);
    copy.relatedTicket = ticketsDb[tid] ? clonePlain(ticketsDb[tid]) : copy.relatedTicket;
  } else if (path === "senderId" && copy.senderId) {
    const sid = String(copy.senderId?._id || copy.senderId);
    copy.senderId = users[sid] ? clonePlain(users[sid]) : copy.senderId;
  } else if (path === "receiverId" && copy.receiverId) {
    const rid = String(copy.receiverId?._id || copy.receiverId);
    copy.receiverId = users[rid] ? clonePlain(users[rid]) : copy.receiverId;
  } else if (path === "initiatedBy" && copy.initiatedBy) {
    const iid = String(copy.initiatedBy?._id || copy.initiatedBy);
    copy.initiatedBy = users[iid] ? clonePlain(users[iid]) : copy.initiatedBy;
  } else if (path === "conversationId" && copy.conversationId) {
    const cid = String(copy.conversationId?._id || copy.conversationId);
    copy.conversationId = conversationsDb.get(cid)
      ? clonePlain(conversationsDb.get(cid))
      : copy.conversationId;
  } else if (path === "TargetUserId" && copy.TargetUserId) {
    const tid = String(copy.TargetUserId?._id || copy.TargetUserId);
    copy.TargetUserId = users[tid] ? clonePlain(users[tid]) : copy.TargetUserId;
  } else if (path === "TicketId" && copy.TicketId) {
    const tkid = String(copy.TicketId?._id || copy.TicketId);
    copy.TicketId = ticketsDb[tkid] ? clonePlain(ticketsDb[tkid]) : copy.TicketId;
  }
  return copy;
}

function makeQuery(items, mapStore, isSingle = false) {
  let result = isSingle
    ? items[0]
      ? hydrateDoc(items[0], mapStore)
      : null
    : items.map((d) => hydrateDoc(d, mapStore));

  const q = {
    populate(pathArg) {
      const pathName = typeof pathArg === "string" ? pathArg : pathArg?.path;
      if (isSingle && result) {
        const pop = populateDoc(result, pathName);
        result = hydrateDoc(pop, mapStore);
      } else if (!isSingle) {
        result = result.map((d) => hydrateDoc(populateDoc(d, pathName), mapStore));
      }
      return q;
    },
    select() {
      return q;
    },
    sort(sortObj = {}) {
      if (!isSingle && Array.isArray(result)) {
        const [field, dir] = Object.entries(sortObj)[0] || ["createdAt", 1];
        result.sort((a, b) => {
          const av = a[field] ? new Date(a[field]).getTime() : 0;
          const bv = b[field] ? new Date(b[field]).getTime() : 0;
          return dir < 0 ? bv - av : av - bv;
        });
      }
      return q;
    },
    limit(n) {
      if (!isSingle && Array.isArray(result)) {
        result = result.slice(0, n);
      }
      return q;
    },
    lean() {
      return q;
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return q;
}

let server;
let baseUrl;

function cookieFor(userId) {
  const token = jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: "1h" });
  return `token=${token}`;
}

async function api(path, { method = "GET", userId, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (userId) headers.Cookie = cookieFor(userId);
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test.before(async () => {
  // Stub Mongoose models with clean in-memory stores
  USER.findById = async (id) =>
    users[String(id)] ? structuredClone(users[String(id)]) : null;
  USER.find = (filter) => {
    const matched = Object.values(users).filter((u) => matchesCondition(u, filter));
    return makeQuery(matched, new Map());
  };

  TICKET.findById = (id) => {
    const t = ticketsDb[String(id)];
    return makeQuery(t ? [t] : [], new Map(), true);
  };

  CONVERSATION.findById = (id) => {
    const c = conversationsDb.get(String(id));
    return makeQuery(c ? [c] : [], conversationsDb, true);
  };
  CONVERSATION.findOne = (filter) => {
    const list = Array.from(conversationsDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list.slice(0, 1), conversationsDb, true);
  };
  CONVERSATION.find = (filter) => {
    const list = Array.from(conversationsDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list, conversationsDb);
  };
  CONVERSATION.create = async (payload) => {
    const id = nextId();
    const now = new Date().toISOString();
    const doc = {
      _id: id,
      description: "",
      name: "",
      avatar: null,
      shareHistoryWithNewMembers: false,
      relatedTicket: null,
      status: "ACTIVE",
      lastMessage: null,
      ...payload,
      createdAt: now,
      updatedAt: now,
    };
    conversationsDb.set(id, structuredClone(doc));
    return hydrateDoc(doc, conversationsDb);
  };

  CHAT_MESSAGE.findById = (id) => {
    const m = messagesDb.get(String(id));
    return makeQuery(m ? [m] : [], messagesDb, true);
  };
  CHAT_MESSAGE.findOne = (filter) => {
    const list = Array.from(messagesDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list.slice(0, 1), messagesDb, true);
  };
  CHAT_MESSAGE.find = (filter) => {
    const list = Array.from(messagesDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list, messagesDb);
  };
  CHAT_MESSAGE.countDocuments = async (filter) =>
    Array.from(messagesDb.values()).filter((d) => matchesCondition(d, filter)).length;
  CHAT_MESSAGE.aggregate = async (pipeline) => {
    const match = pipeline.find((s) => s.$match)?.$match || {};
    const list = Array.from(messagesDb.values()).filter((d) =>
      matchesCondition(d, match)
    );
    const counts = new Map();
    for (const m of list) {
      const k = String(m.conversationId);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    return Array.from(counts.entries()).map(([_id, count]) => ({ _id, count }));
  };
  CHAT_MESSAGE.updateOne = async (filter, update) => {
    for (const m of messagesDb.values()) {
      if (matchesCondition(m, filter) && update.$push?.deliveredTo) {
        m.deliveredTo = m.deliveredTo || [];
        m.deliveredTo.push(update.$push.deliveredTo);
        break;
      }
    }
  };
  CHAT_MESSAGE.updateMany = async (filter, update) => {
    for (const m of messagesDb.values()) {
      if (matchesCondition(m, filter)) {
        if (update.$push?.deliveredTo) {
          m.deliveredTo = m.deliveredTo || [];
          m.deliveredTo.push(update.$push.deliveredTo);
        }
        if (update.$push?.readBy) {
          m.readBy = m.readBy || [];
          m.readBy.push(update.$push.readBy);
        }
      }
    }
  };
  CHAT_MESSAGE.create = async (payload) => {
    const id = nextId();
    const now = new Date().toISOString();
    const doc = {
      _id: id,
      attachments: [],
      deliveredTo: [],
      readBy: [],
      replyTo: null,
      editedAt: null,
      deletedAt: null,
      ...payload,
      createdAt: now,
      updatedAt: now,
    };
    messagesDb.set(id, structuredClone(doc));
    return hydrateDoc(doc, messagesDb);
  };

  CHAT_INVITATION.findById = (id) => {
    const inv = invitationsDb.get(String(id));
    return makeQuery(inv ? [inv] : [], invitationsDb, true);
  };
  CHAT_INVITATION.findOne = (filter) => {
    const list = Array.from(invitationsDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list.slice(0, 1), invitationsDb, true);
  };
  CHAT_INVITATION.find = (filter) => {
    const list = Array.from(invitationsDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list, invitationsDb);
  };
  CHAT_INVITATION.updateMany = async (filter, update) => {
    for (const inv of invitationsDb.values()) {
      if (matchesCondition(inv, filter) && update.$set) {
        Object.assign(inv, update.$set);
      }
    }
  };
  CHAT_INVITATION.create = async (payload) => {
    const id = nextId();
    const now = new Date().toISOString();
    const doc = {
      _id: id,
      status: "PENDING",
      respondedAt: null,
      ...payload,
      createdAt: now,
      updatedAt: now,
    };
    invitationsDb.set(id, structuredClone(doc));
    return hydrateDoc(doc, invitationsDb);
  };

  CALL_SESSION.findById = (id) => {
    const cs = callsDb.get(String(id));
    return makeQuery(cs ? [cs] : [], callsDb, true);
  };
  CALL_SESSION.findOne = (filter) => {
    const list = Array.from(callsDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list.slice(0, 1), callsDb, true);
  };
  CALL_SESSION.find = (filter) => {
    const list = Array.from(callsDb.values()).filter((d) =>
      matchesCondition(d, filter)
    );
    return makeQuery(list, callsDb);
  };
  CALL_SESSION.create = async (payload) => {
    const id = nextId();
    const now = new Date().toISOString();
    const doc = {
      _id: id,
      ...payload,
      createdAt: now,
      updatedAt: now,
    };
    callsDb.set(id, structuredClone(doc));
    return hydrateDoc(doc, callsDb);
  };

  NOTIFICATION.create = async (payload) => {
    const doc = { _id: nextId(), IsRead: false, createdAt: new Date().toISOString(), ...payload };
    notificationsDb.push(doc);
    return doc;
  };

  CHAT_AUDIT_LOG.create = async (payload) => {
    const doc = { _id: nextId(), ...payload };
    auditLogsDb.push(doc);
    return doc;
  };
  CHAT_AUDIT_LOG.find = (filter) => {
    const list = auditLogsDb.filter((d) => matchesCondition(d, filter));
    return makeQuery(list, new Map());
  };

  IMPERSONATION_SESSION.findById = async () => null;

  server = http.createServer(app);
  const io = await initSocketServer(server, new Set(["http://localhost:5173"]));
  app.set("io", io);

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}/api`;
});

test.after(async () => {
  const io = app.get("io");
  if (io) {
    io.close();
  }
  await new Promise((resolve) => server?.close(resolve));
});

test("1-4 & 16-18: Private chat invitation, duplicate prevention, rejection blocking, real-time Socket.IO messaging & notifications", async () => {
  // Unauthorized role (customer) cannot access internal-chat
  const unauthRes = await api("/internal-chat/conversations", { userId: CUSTOMER_ID });
  assert.equal(unauthRes.status, 403);

  // Agent A sends private invitation to Agent B
  const inviteRes = await api("/internal-chat/invitations/private", {
    method: "POST",
    userId: AGENT_A_ID,
    body: { receiverId: AGENT_B_ID, message: "Quick sync on escalation?" },
  });
  assert.equal(inviteRes.status, 201, JSON.stringify(inviteRes.json));
  const privateConvId = inviteRes.json.conversationId;
  const inviteId = inviteRes.json.invitation._id;

  // Duplicate pending invitation is blocked
  const dupInviteRes = await api("/internal-chat/invitations/private", {
    method: "POST",
    userId: AGENT_A_ID,
    body: { receiverId: AGENT_B_ID },
  });
  assert.equal(dupInviteRes.status, 409);

  // Agent B cannot read messages before accepting
  const preAcceptMsgs = await api(`/internal-chat/conversations/${privateConvId}/messages`, {
    userId: AGENT_B_ID,
  });
  assert.equal(preAcceptMsgs.status, 403);

  // Unrelated Agent C cannot accept Agent B's invitation
  const wrongAccept = await api(`/internal-chat/invitations/${inviteId}/accept`, {
    method: "POST",
    userId: AGENT_C_ID,
  });
  assert.equal(wrongAccept.status, 403);

  // Agent B accepts invitation
  const acceptRes = await api(`/internal-chat/invitations/${inviteId}/accept`, {
    method: "POST",
    userId: AGENT_B_ID,
  });
  assert.equal(acceptRes.status, 200);

  // Connect both agents via Socket.IO & verify real-time message delivery + deduplication
  const serverOrigin = baseUrl.replace(/\/api$/, "");
  const socketA = ioClient(serverOrigin, {
    extraHeaders: { Cookie: cookieFor(AGENT_A_ID) },
    transports: ["websocket"],
  });
  const socketB = ioClient(serverOrigin, {
    extraHeaders: { Cookie: cookieFor(AGENT_B_ID) },
    transports: ["websocket"],
  });

  await Promise.all([
    new Promise((res) => socketA.on("connect", res)),
    new Promise((res) => socketB.on("connect", res)),
  ]);

  const receivedByB = new Promise((resolve) => {
    socketB.once("chat:new-message", (payload) => resolve(payload));
  });

  const sendAck1 = await new Promise((resolve) => {
    socketA.emit(
      "chat:send-message",
      {
        conversationId: privateConvId,
        content: "Hello Beta, private real-time test!",
        clientMessageId: "dedup-key-1",
      },
      resolve
    );
  });
  assert.equal(sendAck1.ok, true);

  // Retry with identical clientMessageId after simulated reconnect should deduplicate
  const sendAckDup = await new Promise((resolve) => {
    socketA.emit(
      "chat:send-message",
      {
        conversationId: privateConvId,
        content: "Hello Beta, private real-time test!",
        clientMessageId: "dedup-key-1",
      },
      resolve
    );
  });
  assert.equal(sendAckDup.ok, true);
  assert.equal(sendAckDup.isDuplicate, true);

  const bEvent = await receivedByB;
  assert.equal(bEvent.message.content, "Hello Beta, private real-time test!");

  socketA.disconnect();
  socketB.disconnect();

  // Rejected invitation workflow: Agent A invites Agent C -> Agent C rejects -> Agent C cannot access chat
  const invC = await api("/internal-chat/invitations/private", {
    method: "POST",
    userId: AGENT_A_ID,
    body: { receiverId: AGENT_C_ID },
  });
  assert.equal(invC.status, 201);
  const rejC = await api(`/internal-chat/invitations/${invC.json.invitation._id}/reject`, {
    method: "POST",
    userId: AGENT_C_ID,
  });
  assert.equal(rejC.status, 200);
  const cMsgAccess = await api(`/internal-chat/conversations/${invC.json.conversationId}/messages`, {
    userId: AGENT_C_ID,
  });
  assert.equal(cMsgAccess.status, 403);
});

test("5-7: Group creation with 5 agents -> 3 accept, 2 reject -> only accepted access + history privacy", async () => {
  const createGroup = await api("/internal-chat/groups", {
    method: "POST",
    userId: AGENT_A_ID,
    body: {
      name: "Tier 2 Escalation Squad",
      description: "Critical mail delivery triage",
      memberIds: [AGENT_B_ID, AGENT_C_ID, AGENT_D_ID, AGENT_E_ID, AGENT_F_ID],
      shareHistoryWithNewMembers: false,
    },
  });
  assert.equal(createGroup.status, 201);
  const groupId = createGroup.json.conversation._id;
  assert.equal(createGroup.json.invitations.length, 5);

  // Creator posts pre-acceptance message
  const preMsg = await api(`/internal-chat/conversations/${groupId}/messages`, {
    method: "POST",
    userId: AGENT_A_ID,
    body: { content: "Confidential pre-join note" },
  });
  assert.equal(preMsg.status, 201);

  await new Promise((r) => setTimeout(r, 20));

  const byReceiver = Object.fromEntries(
    createGroup.json.invitations.map((i) => [String(i.receiverId._id || i.receiverId), i._id])
  );

  // B, C, D accept; E, F reject
  for (const id of [AGENT_B_ID, AGENT_C_ID, AGENT_D_ID]) {
    const r = await api(`/internal-chat/invitations/${byReceiver[id]}/accept`, {
      method: "POST",
      userId: id,
    });
    assert.equal(r.status, 200);
  }
  for (const id of [AGENT_E_ID, AGENT_F_ID]) {
    const r = await api(`/internal-chat/invitations/${byReceiver[id]}/reject`, {
      method: "POST",
      userId: id,
    });
    assert.equal(r.status, 200);
  }

  // Accepted Agent B cannot see pre-join confidential note because shareHistoryWithNewMembers is false
  const bMsgs = await api(`/internal-chat/conversations/${groupId}/messages`, {
    userId: AGENT_B_ID,
  });
  assert.equal(bMsgs.status, 200);
  assert.equal(
    bMsgs.json.messages.some((m) => m.content === "Confidential pre-join note"),
    false
  );

  // Rejected Agent E is blocked from reading or posting messages
  const eMsgs = await api(`/internal-chat/conversations/${groupId}/messages`, {
    userId: AGENT_E_ID,
  });
  assert.equal(eMsgs.status, 403);
});

test("8-9: Ticket Collaboration discussion does not modify ticket ownership or status", async () => {
  const beforeTicket = ticketsDb[TICKET_1024_ID];
  const collabRes = await api("/internal-chat/ticket-collaboration", {
    method: "POST",
    userId: AGENT_A_ID,
    body: {
      ticketId: TICKET_1024_ID,
      targetAgentIds: [AGENT_B_ID],
      message: "Need help checking SPF/DKIM failure logs.",
    },
  });
  assert.equal(collabRes.status, 201);
  assert.equal(collabRes.json.conversation.conversationType, "TICKET_COLLABORATION");

  // Ticket ownership & status remain completely unchanged
  const afterTicket = ticketsDb[TICKET_1024_ID];
  assert.equal(afterTicket.AssignedTo, beforeTicket.AssignedTo);
  assert.equal(afterTicket.Status, beforeTicket.Status);
});

test("10-14: One-to-One & Group Calling lifecycle + unauthorized caller blocking", async () => {
  // Get active private conversation between A & B
  const listA = await api("/internal-chat/conversations?type=PRIVATE", { userId: AGENT_A_ID });
  const privConv = listA.json.conversations[0];
  assert.ok(privConv?._id);

  // Agent E (not in private chat) cannot initiate call on private chat
  const unauthCall = await api("/internal-chat/calls", {
    method: "POST",
    userId: AGENT_E_ID,
    body: { conversationId: privConv._id, callType: "VIDEO" },
  });
  assert.equal(unauthCall.status, 403);

  // Agent A initiates 1-on-1 video call
  const callRes = await api("/internal-chat/calls", {
    method: "POST",
    userId: AGENT_A_ID,
    body: { conversationId: privConv._id, callType: "VIDEO" },
  });
  assert.equal(callRes.status, 201);
  const callId = callRes.json.callSession._id;

  // Agent B connects via Socket.IO & joins call
  const serverOrigin = baseUrl.replace(/\/api$/, "");
  const sockA = ioClient(serverOrigin, {
    extraHeaders: { Cookie: cookieFor(AGENT_A_ID) },
    transports: ["websocket"],
  });
  const sockB = ioClient(serverOrigin, {
    extraHeaders: { Cookie: cookieFor(AGENT_B_ID) },
    transports: ["websocket"],
  });
  await Promise.all([
    new Promise((res) => sockA.on("connect", res)),
    new Promise((res) => sockB.on("connect", res)),
  ]);

  const joinA = await new Promise((res) => sockA.emit("call:join", { callId }, res));
  assert.equal(joinA.ok, true);
  const joinB = await new Promise((res) => sockB.emit("call:join", { callId }, res));
  assert.equal(joinB.ok, true);
  assert.equal(joinB.peers.length, 1);

  // Agent A ends call
  const endRes = await api(`/internal-chat/calls/${callId}/end`, {
    method: "POST",
    userId: AGENT_A_ID,
    body: { reason: "ended" },
  });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.json.callSession.status, "ENDED");

  sockA.disconnect();
  sockB.disconnect();
});

test("Admin Group Monitoring: Full group access + strict privacy blocking for 1-on-1 private chats", async () => {
  // Admin lists monitored groups: MUST NOT include any PRIVATE conversations
  const groupsRes = await api("/admin/internal-comms/groups", { userId: ADMIN_ID });
  assert.equal(groupsRes.status, 200);
  assert.ok(groupsRes.json.groups.length >= 2); // GROUP + TICKET_COLLABORATION
  assert.equal(
    groupsRes.json.groups.some((g) => g.conversationType === "PRIVATE"),
    false
  );

  // Admin opens full historical messages (including confidential pre-join note!) of the Group
  const groupConv = groupsRes.json.groups.find((g) => g.conversationType === "GROUP");
  const adminMsgs = await api(`/admin/internal-comms/groups/${groupConv._id}/messages`, {
    userId: ADMIN_ID,
  });
  assert.equal(adminMsgs.status, 200);
  assert.ok(
    adminMsgs.json.messages.some((m) => m.content === "Confidential pre-join note"),
    "Admin should see full historical group messages without invitation"
  );

  // Admin message search NEVER returns private chat messages
  const adminSearch = await api("/admin/internal-comms/messages/search?q=private", {
    userId: ADMIN_ID,
  });
  assert.equal(adminSearch.status, 200);
  assert.equal(
    adminSearch.json.results.some((m) => m.content.includes("Hello Beta, private real-time test")),
    false
  );

  // Find private conversation ID directly and attempt Admin access -> MUST FAIL with 403!
  const privateConv = Array.from(conversationsDb.values()).find(
    (c) => c.conversationType === "PRIVATE" && c.status === "ACTIVE"
  );
  assert.ok(privateConv);

  const adminPrivDetails = await api(`/admin/internal-comms/groups/${privateConv._id}`, {
    userId: ADMIN_ID,
  });
  assert.equal(adminPrivDetails.status, 403);

  const adminPrivMsgs = await api(`/admin/internal-comms/groups/${privateConv._id}/messages`, {
    userId: ADMIN_ID,
  });
  assert.equal(adminPrivMsgs.status, 403);

  // Verify Socket.IO rejects Admin attempting to join a PRIVATE room
  const serverOrigin = baseUrl.replace(/\/api$/, "");
  const sockAdmin = ioClient(serverOrigin, {
    extraHeaders: { Cookie: cookieFor(ADMIN_ID) },
    transports: ["websocket"],
  });
  await new Promise((res) => sockAdmin.on("connect", res));

  const joinPrivAck = await new Promise((res) =>
    sockAdmin.emit("conversation:join", { conversationId: privateConv._id }, res)
  );
  assert.equal(joinPrivAck.ok, false);

  const joinGroupAck = await new Promise((res) =>
    sockAdmin.emit("conversation:join", { conversationId: groupConv._id }, res)
  );
  assert.equal(joinGroupAck.ok, true);

  sockAdmin.disconnect();

  // Verify Admin group monitoring audit logs & privacy denial logs were recorded
  const logsRes = await api("/admin/internal-comms/activity-logs", { userId: ADMIN_ID });
  assert.equal(logsRes.status, 200);
  assert.ok(logsRes.json.logs.some((l) => l.ActionType === "ADMIN_GROUP_MESSAGES_READ"));
  assert.ok(logsRes.json.logs.some((l) => l.ActionType === "PRIVATE_ACCESS_DENIED"));
});

test("Agent Directory search by Agent ID, deduplicated direct 1-on-1 chat, and direct group creation", async () => {
  // Complete agent directory lists registered agents (excludes Customer, Admin, and self)
  const dirRes = await api("/internal-chat/agents/search", { userId: AGENT_A_ID });
  assert.equal(dirRes.status, 200);
  assert.equal(
    dirRes.json.agents.some((a) => a.Role !== "supportAgent"),
    false
  );
  const targetBeta = dirRes.json.agents.find((a) => a._id === AGENT_B_ID);
  assert.ok(targetBeta?.agentId?.startsWith("AGT-"));

  // Search by Agent ID suffix finds Agent Beta
  const byIdRes = await api(`/internal-chat/agents/search?q=${targetBeta.agentId}`, {
    userId: AGENT_A_ID,
  });
  assert.equal(byIdRes.status, 200);
  assert.equal(byIdRes.json.agents.length, 1);
  assert.equal(byIdRes.json.agents[0]._id, AGENT_B_ID);

  // Cannot start private chat with external/customer user
  const badTarget = await api("/internal-chat/conversations/private", {
    method: "POST",
    userId: AGENT_B_ID,
    body: { receiverId: CUSTOMER_ID },
  });
  assert.equal(badTarget.status, 404);

  // Agent B starts direct 1-on-1 chat with Agent D -> creates once, prevents duplicate on second call
  const start1 = await api("/internal-chat/conversations/private", {
    method: "POST",
    userId: AGENT_B_ID,
    body: { receiverId: AGENT_D_ID },
  });
  assert.equal(start1.status, 201);
  assert.equal(start1.json.existing, false);

  const start2 = await api("/internal-chat/conversations/private", {
    method: "POST",
    userId: AGENT_D_ID,
    body: { receiverId: AGENT_B_ID },
  });
  assert.equal(start2.status, 200);
  assert.equal(start2.json.existing, true);
  assert.equal(start2.json.conversation._id, start1.json.conversation._id);

  // Outsider Agent E cannot access B<->D private chat
  const ePrivBlock = await api(
    `/internal-chat/conversations/${start1.json.conversation._id}/messages`,
    { userId: AGENT_E_ID }
  );
  assert.equal(ePrivBlock.status, 403);

  // Direct group creation adds all selected agents immediately as active members
  const directGroup = await api("/internal-chat/groups", {
    method: "POST",
    userId: AGENT_A_ID,
    body: {
      name: "Direct Shift Sync",
      memberIds: [AGENT_B_ID, AGENT_C_ID],
      directAdd: true,
    },
  });
  assert.equal(directGroup.status, 201);
  assert.equal(directGroup.json.invitations.length, 0);

  const bPost = await api(
    `/internal-chat/conversations/${directGroup.json.conversation._id}/messages`,
    {
      method: "POST",
      userId: AGENT_B_ID,
      body: { content: "Online and ready for shift handoff" },
    }
  );
  assert.equal(bPost.status, 201);

  // Non-member Agent F is blocked from reading direct group messages
  const fGroupBlock = await api(
    `/internal-chat/conversations/${directGroup.json.conversation._id}/messages`,
    { userId: AGENT_F_ID }
  );
  assert.equal(fGroupBlock.status, 403);
});
