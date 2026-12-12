/**
 * Dynamic Dashboard Template & Design Management tests.
 * Exercises real Express routes, auth/RBAC middleware, validation, caching,
 * versioning, role assignments, fallback safety, and audit logging.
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
const DASHBOARD_TEMPLATE = require("../module/dashboardTemplateSchema");
const ROLE_DASHBOARD_ASSIGNMENT = require("../module/roleDashboardAssignmentSchema");
const TEMPLATE_VERSION = require("../module/templateVersionSchema");
const DESIGN_AUDIT_LOG = require("../module/designAuditLogSchema");
const { resetSeedFlagForTest } = require("../utils/dashboardDesignRegistry");
const { invalidateDesignCache } = require("../utils/dashboardDesignCache");

const users = {
  "64b000000000000000000001": {
    _id: "64b000000000000000000001",
    Name: "Admin Siddharth",
    Email: "admin@test.local",
    Role: "admin",
    Status: true,
  },
  "64b000000000000000000002": {
    _id: "64b000000000000000000002",
    Name: "Agent Rahul",
    Email: "agent@test.local",
    Role: "supportAgent",
    Status: true,
  },
  "64b000000000000000000003": {
    _id: "64b000000000000000000003",
    Name: "Customer Ananya",
    Email: "customer@test.local",
    Role: "customer",
    Status: true,
  },
};

const tokenCookie = (id) => `token=${jwt.sign({ id }, process.env.JWT_SECRET)}`;
const ADMIN_COOKIE = tokenCookie("64b000000000000000000001");
const AGENT_COOKIE = tokenCookie("64b000000000000000000002");
const CUSTOMER_COOKIE = tokenCookie("64b000000000000000000003");

let templatesStore = [];
let assignmentsStore = [];
let versionsStore = [];
let auditStore = [];
let emittedEvents = [];

const orig = {
  userFindById: USER.findById,
  tplFind: DASHBOARD_TEMPLATE.find,
  tplFindOne: DASHBOARD_TEMPLATE.findOne,
  tplCreate: DASHBOARD_TEMPLATE.create,
  tplDeleteOne: DASHBOARD_TEMPLATE.deleteOne,
  assignFind: ROLE_DASHBOARD_ASSIGNMENT.find,
  assignFindOne: ROLE_DASHBOARD_ASSIGNMENT.findOne,
  assignUpdateMany: ROLE_DASHBOARD_ASSIGNMENT.updateMany,
  assignCreate: ROLE_DASHBOARD_ASSIGNMENT.create,
  verFind: TEMPLATE_VERSION.find,
  verFindOne: TEMPLATE_VERSION.findOne,
  verCreate: TEMPLATE_VERSION.create,
  verDeleteMany: TEMPLATE_VERSION.deleteMany,
  logFind: DESIGN_AUDIT_LOG.find,
  logCreate: DESIGN_AUDIT_LOG.create,
};

function matchesQuery(doc, query = {}) {
  for (const [key, val] of Object.entries(query || {})) {
    if (key === "$or") {
      const ok = val.some((sub) => matchesQuery(doc, sub));
      if (!ok) return false;
      continue;
    }
    const docVal = doc[key];
    if (val instanceof RegExp) {
      if (!val.test(String(docVal || ""))) return false;
    } else if (Array.isArray(docVal)) {
      if (!docVal.includes(val)) return false;
    } else if (docVal !== val) {
      return false;
    }
  }
  return true;
}

function makeChain(itemsPromiseOrFn, initialQuery = {}) {
  let sortObj = null;
  let limitNum = null;

  const exec = async () => {
    let list = typeof itemsPromiseOrFn === "function" ? itemsPromiseOrFn() : itemsPromiseOrFn;
    list = list.filter((d) => matchesQuery(d, initialQuery)).map((d) => structuredClone(d));
    if (sortObj) {
      const [[field, dir]] = Object.entries(sortObj);
      list.sort((a, b) => {
        const av = a[field];
        const bv = b[field];
        if (av === bv) return 0;
        const cmp = av > bv ? 1 : -1;
        return dir < 0 ? -cmp : cmp;
      });
    }
    if (limitNum !== null) {
      list = list.slice(0, limitNum);
    }
    return list;
  };

  const chain = {
    sort(obj) {
      sortObj = obj;
      return chain;
    },
    limit(n) {
      limitNum = n;
      return chain;
    },
    populate() {
      return chain;
    },
    select() {
      return chain;
    },
    lean() {
      return exec();
    },
    then(resolve, reject) {
      return exec().then(resolve, reject);
    },
  };
  return chain;
}

function wrapMutableDoc(listRef, doc) {
  if (!doc) return null;
  const clone = structuredClone(doc);
  clone.save = async () => {
    const idx = listRef.findIndex((item) => item._id === clone._id || item.templateId === clone.templateId);
    const plain = { ...clone };
    delete plain.save;
    plain.updatedAt = new Date().toISOString();
    if (idx >= 0) listRef[idx] = structuredClone(plain);
    return clone;
  };
  return clone;
}

let server, base;

before(async () => {
  app.set("io", {
    emit: (event, payload) => {
      emittedEvents.push({ event, payload });
    },
  });

  USER.findById = (id) => {
    const found = users[String(id)] ?? null;
    const p = Promise.resolve(found ? structuredClone(found) : null);
    return {
      select: () => ({ lean: () => p }),
      then: (res, rej) => p.then(res, rej),
    };
  };

  DASHBOARD_TEMPLATE.find = (q = {}) => makeChain(() => templatesStore, q);
  DASHBOARD_TEMPLATE.findOne = (q = {}) => {
    const execMutable = async () => wrapMutableDoc(templatesStore, templatesStore.find((d) => matchesQuery(d, q)));
    const execLean = async () => {
      const found = templatesStore.find((d) => matchesQuery(d, q));
      return found ? structuredClone(found) : null;
    };
    return {
      lean: execLean,
      then: (res, rej) => execMutable().then(res, rej),
    };
  };
  DASHBOARD_TEMPLATE.create = async (doc) => {
    const now = new Date().toISOString();
    const record = {
      ...structuredClone(doc),
      _id: `tpl_${templatesStore.length + 1}_${Date.now()}`,
      createdAt: now,
      updatedAt: now,
    };
    templatesStore.push(record);
    return wrapMutableDoc(templatesStore, record);
  };
  DASHBOARD_TEMPLATE.deleteOne = async (q) => {
    const beforeLen = templatesStore.length;
    templatesStore = templatesStore.filter((d) => !matchesQuery(d, q));
    return { deletedCount: beforeLen - templatesStore.length };
  };

  ROLE_DASHBOARD_ASSIGNMENT.find = (q = {}) => makeChain(() => assignmentsStore, q);
  ROLE_DASHBOARD_ASSIGNMENT.findOne = (q = {}) => ({
    lean: async () => {
      const found = assignmentsStore.find((d) => matchesQuery(d, q));
      return found ? structuredClone(found) : null;
    },
  });
  ROLE_DASHBOARD_ASSIGNMENT.updateMany = async (q, update) => {
    for (const item of assignmentsStore) {
      if (matchesQuery(item, q) && update.$set) {
        Object.assign(item, update.$set);
      }
    }
    return { modifiedCount: 1 };
  };
  ROLE_DASHBOARD_ASSIGNMENT.create = async (doc) => {
    const record = {
      ...structuredClone(doc),
      _id: `assign_${assignmentsStore.length + 1}`,
      assignedAt: doc.assignedAt || new Date().toISOString(),
    };
    assignmentsStore.push(record);
    return structuredClone(record);
  };

  TEMPLATE_VERSION.find = (q = {}) => makeChain(() => versionsStore, q);
  TEMPLATE_VERSION.findOne = (q = {}) => ({
    lean: async () => {
      const found = versionsStore.find((d) => matchesQuery(d, q));
      return found ? structuredClone(found) : null;
    },
  });
  TEMPLATE_VERSION.create = async (doc) => {
    const record = {
      ...structuredClone(doc),
      _id: `ver_${versionsStore.length + 1}`,
      createdAt: new Date().toISOString(),
    };
    versionsStore.push(record);
    return structuredClone(record);
  };
  TEMPLATE_VERSION.deleteMany = async (q) => {
    versionsStore = versionsStore.filter((d) => !matchesQuery(d, q));
    return { deletedCount: 1 };
  };

  DESIGN_AUDIT_LOG.find = (q = {}) => makeChain(() => auditStore, q);
  DESIGN_AUDIT_LOG.create = async (doc) => {
    const record = {
      ...structuredClone(doc),
      _id: `audit_${auditStore.length + 1}`,
      CreatedAt: new Date().toISOString(),
    };
    auditStore.push(record);
    return structuredClone(record);
  };

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  USER.findById = orig.userFindById;
  DASHBOARD_TEMPLATE.find = orig.tplFind;
  DASHBOARD_TEMPLATE.findOne = orig.tplFindOne;
  DASHBOARD_TEMPLATE.create = orig.tplCreate;
  DASHBOARD_TEMPLATE.deleteOne = orig.tplDeleteOne;
  ROLE_DASHBOARD_ASSIGNMENT.find = orig.assignFind;
  ROLE_DASHBOARD_ASSIGNMENT.findOne = orig.assignFindOne;
  ROLE_DASHBOARD_ASSIGNMENT.updateMany = orig.assignUpdateMany;
  ROLE_DASHBOARD_ASSIGNMENT.create = orig.assignCreate;
  TEMPLATE_VERSION.find = orig.verFind;
  TEMPLATE_VERSION.findOne = orig.verFindOne;
  TEMPLATE_VERSION.create = orig.verCreate;
  TEMPLATE_VERSION.deleteMany = orig.verDeleteMany;
  DESIGN_AUDIT_LOG.find = orig.logFind;
  DESIGN_AUDIT_LOG.create = orig.logCreate;
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  templatesStore = [];
  assignmentsStore = [];
  versionsStore = [];
  auditStore = [];
  emittedEvents = [];
  resetSeedFlagForTest();
  invalidateDesignCache();
});

const apiReq = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

test("Active design resolves seeded defaults per authenticated role", async () => {
  const resAgent = await apiReq("GET", "/api/dashboard-design/active", undefined, AGENT_COOKIE);
  assert.equal(resAgent.status, 200);
  const agentBody = await resAgent.json();
  assert.equal(agentBody.data.roleKey, "supportAgent");
  assert.equal(agentBody.data.template.templateId, "crm-indigo-workspace");

  const resAdmin = await apiReq("GET", "/api/dashboard-design/active", undefined, ADMIN_COOKIE);
  assert.equal(resAdmin.status, 200);
  const adminBody = await resAdmin.json();
  assert.equal(adminBody.data.roleKey, "admin");
  assert.equal(adminBody.data.template.templateId, "crm-emerald-executive");
});

test("Non-admin roles cannot access Dashboard Design Management endpoints", async () => {
  const checks = [
    ["GET", "/api/admin/dashboard-design/overview", undefined, AGENT_COOKIE],
    ["POST", "/api/admin/dashboard-design/templates", { templateId: "hack", name: "Hack" }, AGENT_COOKIE],
    ["PUT", "/api/admin/dashboard-design/assignments/supportAgent", { templateId: "crm-emerald-executive" }, AGENT_COOKIE],
    ["GET", "/api/admin/dashboard-design/templates", undefined, CUSTOMER_COOKIE],
    ["PUT", "/api/admin/dashboard-design/assignments/customer", { templateId: "crm-emerald-executive" }, CUSTOMER_COOKIE],
  ];

  for (const [m, p, b, c] of checks) {
    const res = await apiReq(m, p, b, c);
    assert.equal(res.status, 403, `${m} ${p} should reject non-admin with 403`);
  }
});

test("Admin can create, sanitize, update, version-restore, duplicate, and safely guard deletion of assigned template", async () => {
  const createRes = await apiReq(
    "POST",
    "/api/admin/dashboard-design/templates",
    {
      templateId: "crm-custom-gold",
      name: "Gold <script>alert(1)</script> Ops",
      description: "Custom theme",
      category: "workspace",
      layoutType: "split-analytics",
      compatibleRoles: ["admin", "supportAgent"],
      themeConfiguration: {
        mode: "light",
        colors: {
          primary: "#b45309",
          secondary: "#78350f",
          accent: "#f59e0b",
          background: "#fffbeb",
          surface: "#ffffff",
          text: "#451a03",
          border: "#fde68a",
        },
      },
    },
    ADMIN_COOKIE
  );
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()).data;
  assert.equal(created.templateId, "crm-custom-gold");
  assert.equal(created.name.includes("<script>"), false);
  assert.equal(created.version, 1);

  // Assign custom template to supportAgent
  const assignRes = await apiReq(
    "PUT",
    "/api/admin/dashboard-design/assignments/supportAgent",
    { templateId: "crm-custom-gold" },
    ADMIN_COOKIE
  );
  assert.equal(assignRes.status, 200);
  assert.ok(emittedEvents.some((e) => e.event === "dashboard:design-updated"));

  // Attempting to delete assigned template must fail with 409
  const delBlocked = await apiReq(
    "DELETE",
    "/api/admin/dashboard-design/templates/crm-custom-gold",
    undefined,
    ADMIN_COOKIE
  );
  assert.equal(delBlocked.status, 409);

  // Update template to v2 then restore back to v1 -> becomes v3 with v1 name
  const updRes = await apiReq(
    "PUT",
    "/api/admin/dashboard-design/templates/crm-custom-gold",
    { name: "Gold Ops Updated", changeDescription: "Rename test" },
    ADMIN_COOKIE
  );
  assert.equal(updRes.status, 200);
  const v2 = (await updRes.json()).data;
  assert.equal(v2.version, 2);
  assert.equal(v2.name, "Gold Ops Updated");

  const versRes = await apiReq(
    "GET",
    "/api/admin/dashboard-design/templates/crm-custom-gold/versions",
    undefined,
    ADMIN_COOKIE
  );
  assert.equal((await versRes.json()).data.length, 2);

  const restoreRes = await apiReq(
    "POST",
    "/api/admin/dashboard-design/templates/crm-custom-gold/versions/1/restore",
    undefined,
    ADMIN_COOKIE
  );
  assert.equal(restoreRes.status, 200);
  const restored = (await restoreRes.json()).data;
  assert.equal(restored.version, 3);
  assert.equal(restored.name, "Gold alert(1) Ops");

  // Duplicate template
  const dupRes = await apiReq(
    "POST",
    "/api/admin/dashboard-design/templates/crm-custom-gold/duplicate",
    { templateId: "crm-custom-gold-v2", name: "Gold Copy" },
    ADMIN_COOKIE
  );
  assert.equal(dupRes.status, 201);

  // Reassign supportAgent back to default, then delete crm-custom-gold succeeds
  const restDef = await apiReq(
    "POST",
    "/api/admin/dashboard-design/assignments/supportAgent/restore-default",
    undefined,
    ADMIN_COOKIE
  );
  assert.equal(restDef.status, 200);

  const delOk = await apiReq(
    "DELETE",
    "/api/admin/dashboard-design/templates/crm-custom-gold",
    undefined,
    ADMIN_COOKIE
  );
  assert.equal(delOk.status, 200);
});

test("Visual template assignment never elevates Agent permissions + inactive template falls back cleanly", async () => {
  // Assign Admin Emerald Executive theme to Agent
  const assignAgent = await apiReq(
    "PUT",
    "/api/admin/dashboard-design/assignments/supportAgent",
    { templateId: "crm-emerald-executive" },
    ADMIN_COOKIE
  );
  assert.equal(assignAgent.status, 200);

  // Agent receives Admin's green visual template
  const agentActive = await apiReq("GET", "/api/dashboard-design/active", undefined, AGENT_COOKIE);
  const agentDesign = await agentActive.json();
  assert.equal(agentDesign.data.template.templateId, "crm-emerald-executive");

  // Yet Agent is STILL denied all Admin APIs!
  const forbiddenCheck = await apiReq("GET", "/api/admin/dashboard-design/overview", undefined, AGENT_COOKIE);
  assert.equal(forbiddenCheck.status, 403);

  // Deactivating a newly assigned custom template falls back safely to default template
  await apiReq(
    "POST",
    "/api/admin/dashboard-design/templates",
    {
      templateId: "crm-temp-inactive",
      name: "Temporary Custom",
      compatibleRoles: ["customer"],
    },
    ADMIN_COOKIE
  );
  await apiReq(
    "PUT",
    "/api/admin/dashboard-design/assignments/customer",
    { templateId: "crm-temp-inactive" },
    ADMIN_COOKIE
  );
  await apiReq(
    "PATCH",
    "/api/admin/dashboard-design/templates/crm-temp-inactive/status",
    { status: "INACTIVE" },
    ADMIN_COOKIE
  );

  // Inactive template cannot be newly assigned
  const assignInactive = await apiReq(
    "PUT",
    "/api/admin/dashboard-design/assignments/tl",
    { templateId: "crm-temp-inactive" },
    ADMIN_COOKIE
  );
  assert.equal(assignInactive.status, 400);

  // Customer safely resolves fallback default instead of crashed/blank UI
  const custActive = await apiReq("GET", "/api/dashboard-design/active", undefined, CUSTOMER_COOKIE);
  const custDesign = await custActive.json();
  assert.equal(custDesign.data.template.templateId, "crm-teal-portal");

  // Dynamic new role registration works
  const regRole = await apiReq(
    "POST",
    "/api/admin/dashboard-design/roles",
    { roleKey: "supervisor", roleLabel: "Shift Supervisor", templateId: "crm-emerald-executive" },
    ADMIN_COOKIE
  );
  assert.equal(regRole.status, 201);

  const logsRes = await apiReq("GET", "/api/admin/dashboard-design/audit-logs", undefined, ADMIN_COOKIE);
  const logs = (await logsRes.json()).data;
  assert.ok(logs.some((l) => l.ActionType === "ROLE_REGISTERED"));
});

test("All 6 cross-role combinations between Admin Green, Agent Purple, and Customer Teal apply seamlessly with RBAC intact", async () => {
  const listRes = await apiReq("GET", "/api/admin/dashboard-design/templates", undefined, ADMIN_COOKIE);
  assert.equal(listRes.status, 200);
  const library = (await listRes.json()).data;

  const adminGreen = library.find((t) => t.templateId === "crm-emerald-executive");
  const agentPurple = library.find((t) => t.templateId === "crm-indigo-workspace");
  const customerTeal = library.find((t) => t.templateId === "crm-teal-portal");

  assert.equal(adminGreen?.name, "Admin Green Design");
  assert.equal(agentPurple?.name, "Agent Purple Design");
  assert.equal(agentPurple?.themeConfiguration?.colors?.primary, "#7c3aed");
  assert.equal(customerTeal?.name, "Customer Teal Design");

  const combinations = [
    { templateId: "crm-emerald-executive", roleKey: "supportAgent", cookie: AGENT_COOKIE },
    { templateId: "crm-emerald-executive", roleKey: "customer", cookie: CUSTOMER_COOKIE },
    { templateId: "crm-indigo-workspace", roleKey: "admin", cookie: ADMIN_COOKIE },
    { templateId: "crm-indigo-workspace", roleKey: "customer", cookie: CUSTOMER_COOKIE },
    { templateId: "crm-teal-portal", roleKey: "admin", cookie: ADMIN_COOKIE },
    { templateId: "crm-teal-portal", roleKey: "supportAgent", cookie: AGENT_COOKIE },
  ];

  for (const combo of combinations) {
    emittedEvents = [];
    const applyRes = await apiReq(
      "PUT",
      `/api/admin/dashboard-design/assignments/${combo.roleKey}`,
      { templateId: combo.templateId },
      ADMIN_COOKIE
    );
    assert.equal(applyRes.status, 200);

    // Real-time Socket.IO event broadcast for affected role
    assert.ok(
      emittedEvents.some(
        (e) =>
          e.event === "dashboard:design-updated" &&
          e.payload.roleKey === combo.roleKey &&
          e.payload.templateId === combo.templateId
      )
    );

    // Target role receives assigned design immediately
    const activeRes = await apiReq("GET", "/api/dashboard-design/active", undefined, combo.cookie);
    assert.equal(activeRes.status, 200);
    const activeData = (await activeRes.json()).data;
    assert.equal(activeData.template.templateId, combo.templateId);

    // Non-admin roles remain blocked from Admin endpoints regardless of visual design
    if (combo.roleKey !== "admin") {
      const adminOnly = await apiReq("GET", "/api/admin/dashboard-design/overview", undefined, combo.cookie);
      assert.equal(adminOnly.status, 403);
    }
  }
});
