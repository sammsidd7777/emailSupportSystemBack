const DASHBOARD_TEMPLATE = require("../module/dashboardTemplateSchema");
const ROLE_DASHBOARD_ASSIGNMENT = require("../module/roleDashboardAssignmentSchema");
const {
  BUILT_IN_TEMPLATES,
  REGISTERED_ROLES,
  normalizeRoleKey,
  ensureSeededDesignSystem,
} = require("./dashboardDesignRegistry");

const roleDesignCache = new Map();

function invalidateDesignCache(roleKey = null) {
  if (roleKey) {
    roleDesignCache.delete(normalizeRoleKey(roleKey));
  } else {
    roleDesignCache.clear();
  }
}

function getDefaultTemplateForRole(roleKey) {
  const norm = normalizeRoleKey(roleKey);
  const roleDef = REGISTERED_ROLES.find((r) => r.roleKey === norm);
  const fallbackId = roleDef?.defaultTemplateId || "crm-teal-portal";
  return (
    BUILT_IN_TEMPLATES.find((t) => t.templateId === fallbackId) ||
    BUILT_IN_TEMPLATES[0]
  );
}

async function resolveActiveDesignForRole(rawRoleKey) {
  const roleKey = normalizeRoleKey(rawRoleKey || "customer");
  const cached = roleDesignCache.get(roleKey);
  if (cached) return cached;

  try {
    await ensureSeededDesignSystem();

    const assignment = await ROLE_DASHBOARD_ASSIGNMENT.findOne({
      roleKey,
      isActive: true,
    }).lean();

    let template = null;
    if (assignment?.templateId) {
      template = await DASHBOARD_TEMPLATE.findOne({
        templateId: assignment.templateId,
        status: "ACTIVE",
      }).lean();
    }

    // Safe fallback if assigned template is inactive/unavailable
    if (!template) {
      const def = getDefaultTemplateForRole(roleKey);
      template =
        (await DASHBOARD_TEMPLATE.findOne({
          templateId: def.templateId,
          status: "ACTIVE",
        }).lean()) || def;
    }

    const payload = {
      roleKey,
      assignmentId: assignment?._id ? String(assignment._id) : null,
      assignedAt: assignment?.assignedAt || null,
      template,
    };

    roleDesignCache.set(roleKey, payload);
    return payload;
  } catch {
    return {
      roleKey,
      assignmentId: null,
      assignedAt: null,
      template: getDefaultTemplateForRole(roleKey),
    };
  }
}

module.exports = {
  invalidateDesignCache,
  getDefaultTemplateForRole,
  resolveActiveDesignForRole,
};
