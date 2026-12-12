process.env.JWT_SECRET = process.env.JWT_SECRET || "test-attendance-secret";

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
const ATTENDANCE_PHOTO = require("../module/attendancePhotoSchema");
const ATTENDANCE_PHOTO_BLOB = require("../module/attendancePhotoBlobSchema");
const ATTENDANCE_SETTINGS = require("../module/attendanceSettingsSchema");
const { runExpiredPhotoCleanup } = require("../utils/attendanceCleanupJob");

const oid = (n) => `64c0000000000000000000${String(n).padStart(2, "0")}`;

const ADMIN_ID = oid(1);
const AGENT1_ID = oid(2);
const AGENT2_ID = oid(3);
const CUSTOMER_ID = oid(4);

// Minimal valid 1x1 JPEG binary payload
const VALID_JPEG_BASE64 =
  "data:image/jpeg;base64," +
  Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
  ]).toString("base64");

const users = {
  [ADMIN_ID]: { _id: ADMIN_ID, Name: "Admin", Email: "admin@att.local", Role: "admin", Status: true },
  [AGENT1_ID]: { _id: AGENT1_ID, Name: "Agent One", Email: "a1@att.local", Role: "supportAgent", Status: true },
  [AGENT2_ID]: { _id: AGENT2_ID, Name: "Agent Two", Email: "a2@att.local", Role: "supportAgent", Status: true },
  [CUSTOMER_ID]: { _id: CUSTOMER_ID, Name: "Customer", Email: "cust@att.local", Role: "customer", Status: true },
};

const sessionsStore = [];
const attendanceStore = [];
const photosStore = [];
const photoBlobsStore = [];
const ticketsStore = [];
let settingsDoc = { key: "default", photoRetentionHours: 24 };

const newId = () => new mongoose.Types.ObjectId().toHexString();
const clonePlain = (v) => (v === null || v === undefined ? v : JSON.parse(JSON.stringify(v)));

function matches(doc, cond = {}) {
  for (const [k, v] of Object.entries(cond)) {
    if (k === "$or") {
      if (!v.some((b) => matches(doc, b))) return false;
      continue;
    }
    const dv = doc[k];
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      if ("$in" in v) {
        if (!v.$in.map(String).includes(String(dv))) return false;
      }
      if ("$nin" in v) {
        if (v.$nin.map(String).includes(String(dv))) return false;
      }
      if ("$lte" in v) {
        if (new Date(dv).getTime() > new Date(v.$lte).getTime()) return false;
      }
      if ("$exists" in v) {
        if ((dv !== undefined) !== v.$exists) return false;
      }
      continue;
    }
    if (v === null) {
      if (dv !== null && dv !== undefined) return false;
    } else if (String(dv) !== String(v)) {
      return false;
    }
  }
  return true;
}

function wrap(doc, store) {
  const c = clonePlain(doc);
  Object.defineProperty(c, "toObject", {
    value: () => clonePlain(c),
    enumerable: false,
  });
  Object.defineProperty(c, "save", {
    value: async () => {
      const idx = store.findIndex((x) => String(x._id) === String(c._id));
      const clean = clonePlain(c);
      if (idx >= 0) store[idx] = clean;
      return c;
    },
    enumerable: false,
  });
  return c;
}

function makeQuery(store, filter = {}, single = false) {
  let list = store.filter((d) => matches(d, filter));
  let popFields = [];
  let sortObj = null;
  let limitN = null;

  const q = {
    populate(p) {
      popFields.push(p);
      return q;
    },
    select() {
      return q;
    },
    sort(s) {
      sortObj = s;
      return q;
    },
    limit(n) {
      limitN = n;
      return q;
    },
    lean() {
      return q;
    },
    then(resolve, reject) {
      let out = list.map((d) => wrap(d, store));
      if (sortObj) {
        const [[field, dir]] = Object.entries(sortObj);
        out.sort((a, b) => {
          const av = new Date(a[field] || 0).getTime() || 0;
          const bv = new Date(b[field] || 0).getTime() || 0;
          return dir >= 0 ? av - bv : bv - av;
        });
      }
      if (limitN !== null) out = out.slice(0, limitN);
      for (const p of popFields) {
        out = out.map((item) => {
          const copy = wrap(item, store);
          if (p === "agentId" && copy.agentId && users[String(copy.agentId)]) {
            copy.agentId = clonePlain(users[String(copy.agentId)]);
          } else if (p === "checkInPhotoId" && copy.checkInPhotoId) {
            const ph = photosStore.find((x) => String(x._id) === String(copy.checkInPhotoId));
            if (ph) copy.checkInPhotoId = clonePlain(ph);
          } else if (p === "checkOutPhotoId" && copy.checkOutPhotoId) {
            const ph = photosStore.find((x) => String(x._id) === String(copy.checkOutPhotoId));
            if (ph) copy.checkOutPhotoId = clonePlain(ph);
          } else if (p === "AssignedTo" && copy.AssignedTo && users[String(copy.AssignedTo)]) {
            copy.AssignedTo = clonePlain(users[String(copy.AssignedTo)]);
          }
          return copy;
        });
      }
      return Promise.resolve(single ? out[0] || null : out).then(resolve, reject);
    },
  };
  return q;
}

let server, baseUrl;

function makeCookie(userId, sessionId = null) {
  const payload = sessionId ? { id: userId, sid: sessionId } : { id: userId };
  return `token=${jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "1h" })}`;
}

async function api(method, path, body, cookie) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("image/")) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buffer: buf, contentType };
  }
  const json = await res.json();
  return { status: res.status, json };
}

before(async () => {
  USER.findById = async (id) => (users[String(id)] ? clonePlain(users[String(id)]) : null);
  USER.find = (f = {}) => makeQuery(Object.values(users), f);

  AGENT_SESSION.create = async (data) => {
    const doc = { _id: newId(), ...data };
    sessionsStore.push(doc);
    return wrap(doc, sessionsStore);
  };
  AGENT_SESSION.findOne = (f = {}) => makeQuery(sessionsStore, f, true);
  AGENT_SESSION.updateOne = async (f, upd) => {
    const found = sessionsStore.find((d) => matches(d, f));
    if (found && upd.$set) Object.assign(found, upd.$set);
  };
  AGENT_SESSION.updateMany = async (f, upd) => {
    for (const d of sessionsStore) {
      if (matches(d, f) && upd.$set) Object.assign(d, upd.$set);
    }
  };

  ATTENDANCE.create = async (data) => {
    const dup = attendanceStore.find(
      (x) => String(x.agentId) === String(data.agentId) && x.dateKey === data.dateKey
    );
    if (dup) {
      const err = new Error("Duplicate key");
      err.code = 11000;
      throw err;
    }
    const doc = { _id: newId(), breaks: [], totalBreakMinutes: 0, totalWorkMinutes: 0, checkOutAt: null, ...data };
    attendanceStore.push(doc);
    return wrap(doc, attendanceStore);
  };
  ATTENDANCE.find = (f = {}) => makeQuery(attendanceStore, f);
  ATTENDANCE.findOne = (f = {}) => makeQuery(attendanceStore, f, true);
  ATTENDANCE.findOneAndUpdate = async (f, upd) => {
    const idx = attendanceStore.findIndex((d) => matches(d, f));
    if (idx < 0) return null;
    if (upd.$set) Object.assign(attendanceStore[idx], upd.$set);
    if (upd.$push?.breaks) {
      attendanceStore[idx].breaks = attendanceStore[idx].breaks || [];
      attendanceStore[idx].breaks.push(upd.$push.breaks);
    }
    return wrap(attendanceStore[idx], attendanceStore);
  };
  ATTENDANCE.deleteOne = async ({ _id }) => {
    const idx = attendanceStore.findIndex((x) => String(x._id) === String(_id));
    if (idx >= 0) attendanceStore.splice(idx, 1);
  };

  ATTENDANCE_PHOTO.create = async (data) => {
    const doc = { _id: newId(), ...data };
    photosStore.push(doc);
    return wrap(doc, photosStore);
  };
  ATTENDANCE_PHOTO.findById = async (id) => {
    const doc = photosStore.find((x) => String(x._id) === String(id));
    return doc ? wrap(doc, photosStore) : null;
  };
  ATTENDANCE_PHOTO.find = (f = {}) => makeQuery(photosStore, f);
  ATTENDANCE_PHOTO.deleteOne = async ({ _id }) => {
    const idx = photosStore.findIndex((x) => String(x._id) === String(_id));
    if (idx >= 0) photosStore.splice(idx, 1);
  };

  ATTENDANCE_PHOTO_BLOB.create = async (data) => {
    const doc = {
      _id: newId(),
      ...data,
      data: Buffer.isBuffer(data.data) ? Buffer.from(data.data) : Buffer.from(data.data || []),
    };
    photoBlobsStore.push(doc);
    return doc;
  };
  ATTENDANCE_PHOTO_BLOB.findOne = (f = {}) => makeQuery(photoBlobsStore, f, true);
  ATTENDANCE_PHOTO_BLOB.deleteOne = async ({ storageKey }) => {
    const idx = photoBlobsStore.findIndex((x) => String(x.storageKey) === String(storageKey));
    if (idx >= 0) {
      photoBlobsStore.splice(idx, 1);
      return { deletedCount: 1 };
    }
    return { deletedCount: 0 };
  };

  ATTENDANCE_SETTINGS.findOne = () => ({
    lean: async () => clonePlain(settingsDoc),
  });
  ATTENDANCE_SETTINGS.findOneAndUpdate = async (_f, upd) => {
    Object.assign(settingsDoc, upd.$set || {});
    return clonePlain(settingsDoc);
  };

  TICKET.findById = (id) => makeQuery(ticketsStore, { _id: id }, true);
  TICKET.findOneAndUpdate = (f, upd) => {
    const idx = ticketsStore.findIndex((d) => matches(d, f));
    const q = {
      populate() {
        return q;
      },
      then(resolve) {
        if (idx < 0) return resolve(null);
        Object.assign(ticketsStore[idx], upd.$set || {});
        resolve(wrap(ticketsStore[idx], ticketsStore));
      },
    };
    return q;
  };
  TICKETMESSAGE.findOne = () => ({
    sort: async () => null,
  });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  sessionsStore.length = 0;
  attendanceStore.length = 0;
  photosStore.length = 0;
  photoBlobsStore.length = 0;
  ticketsStore.length = 0;
  settingsDoc = { key: "default", photoRetentionHours: 24 };
});

test("1-6: Mandatory check-in/out photo enforcement, duplicate blocks, break eligibility, and ticket race protection", async () => {
  const sess1 = {
    _id: newId(),
    userId: AGENT1_ID,
    sessionId: "sess-a1",
    status: "ACTIVE",
    loggedInAt: new Date(),
    expiresAt: new Date(Date.now() + 3600 * 1000),
  };
  sessionsStore.push(sess1);
  const a1Cookie = makeCookie(AGENT1_ID, "sess-a1");
  const adminCookie = makeCookie(ADMIN_ID);

  // Create an unassigned open ticket
  const ticketId = newId();
  ticketsStore.push({
    _id: ticketId,
    TicketNumber: "TKT-9001",
    Subject: "Billing error",
    Status: "open",
    Priority: "high",
    AssignedTo: null,
    Assigned: false,
  });

  // Availability starts LOGGED_IN_NOT_CHECKED_IN; ticket assignment MUST be blocked (409)
  const meInitial = await api("GET", "/attendance/me", undefined, a1Cookie);
  assert.equal(meInitial.status, 200);
  assert.equal(meInitial.json.availability.state, "LOGGED_IN_NOT_CHECKED_IN");

  const assignBeforeCheckIn = await api(
    "PATCH",
    `/tickets/${ticketId}/assign`,
    { agentId: AGENT1_ID },
    adminCookie
  );
  assert.equal(assignBeforeCheckIn.status, 409);

  // 1. Check-in without photo -> Blocked (400)
  const noPhotoIn = await api("POST", "/attendance/check-in", {}, a1Cookie);
  assert.equal(noPhotoIn.status, 400);
  assert.equal(attendanceStore.length, 0);

  // Invalid photo format -> Blocked (400) and upload failure does not complete attendance
  const badPhotoIn = await api(
    "POST",
    "/attendance/check-in",
    { photoData: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
    a1Cookie
  );
  assert.equal(badPhotoIn.status, 400);
  assert.equal(attendanceStore.length, 0);

  // 2. Check-in with valid live JPEG photo -> Allowed (201) + AVAILABLE
  const validIn = await api(
    "POST",
    "/attendance/check-in",
    { photoData: VALID_JPEG_BASE64 },
    a1Cookie
  );
  assert.equal(validIn.status, 201);
  assert.equal(validIn.json.availability.state, "AVAILABLE");
  assert.equal(photosStore.length, 1);
  assert.equal(photoBlobsStore.length, 1);
  assert.equal(photoBlobsStore[0].storageKey, photosStore[0].storageKey);

  // Duplicate check-in -> Blocked (409)
  const dupIn = await api(
    "POST",
    "/attendance/check-in",
    { photoData: VALID_JPEG_BASE64 },
    a1Cookie
  );
  assert.equal(dupIn.status, 409);

  // Ticket assignment succeeds when AVAILABLE
  const assignSuccess = await api(
    "PATCH",
    `/tickets/${ticketId}/assign`,
    { agentId: AGENT1_ID },
    adminCookie
  );
  assert.equal(assignSuccess.status, 200);

  // Start Break -> ON_BREAK -> blocks NEW assignments, preserves existing ticket
  const brkStart = await api("POST", "/attendance/break/start", { reason: "Lunch" }, a1Cookie);
  assert.equal(brkStart.status, 200);
  assert.equal(brkStart.json.availability.state, "ON_BREAK");
  assert.equal(String(ticketsStore[0].AssignedTo), AGENT1_ID);

  const ticket2Id = newId();
  ticketsStore.push({
    _id: ticket2Id,
    TicketNumber: "TKT-9002",
    Subject: "Login loop",
    Status: "open",
    Priority: "medium",
    AssignedTo: null,
    Assigned: false,
  });

  const assignOnBreak = await api(
    "PATCH",
    `/tickets/${ticket2Id}/assign`,
    { agentId: AGENT1_ID },
    adminCookie
  );
  assert.equal(assignOnBreak.status, 409);

  // End break -> AVAILABLE again
  const brkEnd = await api("POST", "/attendance/break/end", {}, a1Cookie);
  assert.equal(brkEnd.status, 200);
  assert.equal(brkEnd.json.availability.state, "AVAILABLE");

  // 3. Check-out without photo -> Blocked (400)
  const noPhotoOut = await api("POST", "/attendance/check-out", {}, a1Cookie);
  assert.equal(noPhotoOut.status, 400);
  assert.equal(attendanceStore[0].checkOutAt, null);

  // 4. Check-out with valid fresh photo -> Allowed (200) -> CHECKED_OUT blocks new tickets
  const validOut = await api(
    "POST",
    "/attendance/check-out",
    { photoData: VALID_JPEG_BASE64 },
    a1Cookie
  );
  assert.equal(validOut.status, 200);
  assert.equal(validOut.json.availability.state, "CHECKED_OUT");
  assert.equal(photosStore.length, 2);

  const assignAfterOut = await api(
    "PATCH",
    `/tickets/${ticket2Id}/assign`,
    { agentId: AGENT1_ID },
    adminCookie
  );
  assert.equal(assignAfterOut.status, 409);

  // Duplicate check-out blocked
  const dupOut = await api(
    "POST",
    "/attendance/check-out",
    { photoData: VALID_JPEG_BASE64 },
    a1Cookie
  );
  assert.equal(dupOut.status, 409);
});

test("7-8: Admin photo viewing permissions, signed URLs, automatic expiry deletion, and history retention", async () => {
  sessionsStore.push({
    _id: newId(),
    userId: AGENT1_ID,
    sessionId: "sess-exp",
    status: "ACTIVE",
    loggedInAt: new Date(),
    expiresAt: new Date(Date.now() + 3600 * 1000),
  });
  const a1Cookie = makeCookie(AGENT1_ID, "sess-exp");
  const adminCookie = makeCookie(ADMIN_ID);
  const custCookie = makeCookie(CUSTOMER_ID);

  // Agent checks in with photo
  const inRes = await api(
    "POST",
    "/attendance/check-in",
    { photoData: VALID_JPEG_BASE64 },
    a1Cookie
  );
  assert.equal(inRes.status, 201);

  const storedKey = photosStore[0].storageKey;
  assert.equal(
    photoBlobsStore.some((b) => b.storageKey === storedKey),
    true
  );

  // Authorized Admin views overview + signed photo file BEFORE expiry
  const overviewBefore = await api("GET", "/attendance/admin/overview", undefined, adminCookie);
  assert.equal(overviewBefore.status, 200);
  const a1Row = overviewBefore.json.agents.find((r) => String(r.agent._id) === AGENT1_ID);
  assert.equal(a1Row.attendance.checkInPhoto.expired, false);
  const viewUrl = a1Row.attendance.checkInPhoto.viewUrl;
  assert.ok(viewUrl);

  const imgFetch = await api("GET", viewUrl, undefined, adminCookie);
  assert.equal(imgFetch.status, 200);
  assert.equal(imgFetch.contentType.includes("image/jpeg"), true);

  // Customer & Agent cannot access photo or admin overview
  const agentViewPhoto = await api("GET", viewUrl, undefined, a1Cookie);
  assert.equal(agentViewPhoto.status, 403);
  const custOverview = await api("GET", "/attendance/admin/overview", undefined, custCookie);
  assert.equal(custOverview.status, 403);

  // Simulate expiry & run scheduled cleanup job
  photosStore[0].expiresAt = new Date(Date.now() - 1000).toISOString();
  const cleanupSummary = await runExpiredPhotoCleanup();
  assert.equal(cleanupSummary.deletedCount, 1);

  // Actual stored image blob MUST be deleted
  assert.equal(
    photoBlobsStore.some((b) => b.storageKey === storedKey),
    false
  );

  // Fetching expired photo URL now returns 410 Gone
  const imgAfterExpiry = await api("GET", viewUrl, undefined, adminCookie);
  assert.equal(imgAfterExpiry.status, 410);

  // Admin overview & history show "Photo expired" while keeping attendance record intact!
  const historyAfter = await api("GET", "/attendance/admin/history", undefined, adminCookie);
  assert.equal(historyAfter.status, 200);
  assert.equal(historyAfter.json.records.length, 1);
  assert.equal(historyAfter.json.records[0].checkInPhoto.expired, true);
  assert.equal(historyAfter.json.records[0].checkInPhoto.message, "Photo expired");

  // Logout marks AGENT_SESSION LOGGED_OUT immediately
  const logoutRes = await api("POST", "/auth/logout", undefined, a1Cookie);
  assert.equal(logoutRes.status, 200);
  assert.equal(sessionsStore[0].status, "LOGGED_OUT");
});

test("9-10: Storage failure blocks check-in without orphan attendance, and check-out without check-in is blocked", async () => {
  sessionsStore.push({
    _id: newId(),
    userId: AGENT2_ID,
    sessionId: "sess-a2",
    status: "ACTIVE",
    loggedInAt: new Date(),
    expiresAt: new Date(Date.now() + 3600 * 1000),
  });
  const a2Cookie = makeCookie(AGENT2_ID, "sess-a2");

  // Check-out without check-in must fail cleanly (409)
  const outWithoutIn = await api(
    "POST",
    "/attendance/check-out",
    { photoData: VALID_JPEG_BASE64 },
    a2Cookie
  );
  assert.equal(outWithoutIn.status, 409);

  // Storage outage during check-in must fail and create zero attendance/photo records
  const originalBlobCreate = ATTENDANCE_PHOTO_BLOB.create;
  ATTENDANCE_PHOTO_BLOB.create = async () => {
    throw new Error("Simulated object storage failure");
  };

  try {
    const failedIn = await api(
      "POST",
      "/attendance/check-in",
      { photoData: VALID_JPEG_BASE64 },
      a2Cookie
    );
    assert.equal(failedIn.status, 500);
    assert.equal(attendanceStore.length, 0);
    assert.equal(photosStore.length, 0);
    assert.equal(photoBlobsStore.length, 0);
  } finally {
    ATTENDANCE_PHOTO_BLOB.create = originalBlobCreate;
  }

  // Compensating rollback if ATTENDANCE.create fails after photo upload succeeds
  const originalAttCreate = ATTENDANCE.create;
  ATTENDANCE.create = async () => {
    throw new Error("Simulated attendance write failure");
  };

  try {
    const failedAtt = await api(
      "POST",
      "/attendance/check-in",
      { photoData: VALID_JPEG_BASE64 },
      a2Cookie
    );
    assert.equal(failedAtt.status, 500);
    assert.equal(attendanceStore.length, 0);
    assert.equal(photosStore.length, 0);
    assert.equal(photoBlobsStore.length, 0);
  } finally {
    ATTENDANCE.create = originalAttCreate;
  }
});
