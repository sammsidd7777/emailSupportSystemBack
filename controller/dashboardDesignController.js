const jwt = require("jsonwebtoken");
const AppError = require("../utils/AppError");
const catchAsync = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const USER = require("../module/userSchema");
const IMPERSONATION_SESSION = require("../module/impersonationSessionSchema");
const DASHBOARD_TEMPLATE = require("../module/dashboardTemplateSchema");
const ROLE_DASHBOARD_ASSIGNMENT = require("../module/roleDashboardAssignmentSchema");
const TEMPLATE_VERSION = require("../module/templateVersionSchema");
const DESIGN_AUDIT_LOG = require("../module/designAuditLogSchema");
const {
  IMPERSONATION_COOKIE_NAME,
  hashToken,
} = require("../utils/impersonationHelpers");
const {
  REGISTERED_LAYOUTS,
  REGISTERED_ROLES,
  ALLOWED_FONTS,
  BUILT_IN_TEMPLATES,
  stripHtml,
  normalizeRoleKey,
  validateAndSanitizeTemplateInput,
  toTemplateSnapshot,
  ensureSeededDesignSystem,
} = require("../utils/dashboardDesignRegistry");
const {
  invalidateDesignCache,
  getDefaultTemplateForRole,
  resolveActiveDesignForRole,
} = require("../utils/dashboardDesignCache");

async function logDesignAudit(actor, actionType, { templateId = null, roleKey = null, details = {} } = {}) {
  try {
    await DESIGN_AUDIT_LOG.create({
      ActorId: actor._id,
      ActorName: actor.Name || actor.Email || "Admin",
      ActionType: actionType,
      TargetTemplateId: templateId,
      TargetRole: roleKey,
      Details: details,
    });
  } catch (err) {
    console.error("Design audit log write error:", err.message);
  }
}

function emitDesignUpdate(req, payload) {
  const io = req.app?.get("io");
  if (!io) return;
  io.emit("dashboard:design-updated", {
    ...payload,
    timestamp: new Date().toISOString(),
  });
}

async function resolveOptionalSessionRole(req) {
  const token = req?.cookies?.token || req?.cookies?.jwt;
  if (!token) {
    return req.query.role ? normalizeRoleKey(req.query.role) : "customer";
  }
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const primaryUser = await USER.findById(decoded.id).select("Role Status").lean();
    if (!primaryUser || primaryUser.Status === false) {
      return req.query.role ? normalizeRoleKey(req.query.role) : "customer";
    }

    // Respect active impersonation context so Admin viewing as Agent receives Agent's visual theme only
    const impToken = req?.cookies?.[IMPERSONATION_COOKIE_NAME];
    if (impToken && primaryUser.Role === "admin") {
      try {
        const impDecoded = jwt.verify(impToken, process.env.JWT_SECRET);
        const session = await IMPERSONATION_SESSION.findById(impDecoded.sid)
          .select("Status ExpiresAt TokenHash AgentId")
          .lean();
        if (
          session &&
          session.Status === "ACTIVE" &&
          new Date(session.ExpiresAt).getTime() > Date.now() &&
          session.TokenHash === hashToken(impToken)
        ) {
          const agent = await USER.findById(session.AgentId).select("Role Status").lean();
          if (agent && agent.Status !== false) {
            return normalizeRoleKey(agent.Role);
          }
        }
      } catch {
        // Fallback cleanly to primary user role
      }
    }

    return normalizeRoleKey(primaryUser.Role);
  } catch {
    return req.query.role ? normalizeRoleKey(req.query.role) : "customer";
  }
}

async function getSupportedRoleList() {
  const map = new Map();
  for (const r of REGISTERED_ROLES) {
    map.set(r.roleKey, { ...r, isBuiltInRole: true });
  }
  const activeAssigns = await ROLE_DASHBOARD_ASSIGNMENT.find({ isActive: true }).lean();
  for (const a of activeAssigns) {
    if (!map.has(a.roleKey)) {
      map.set(a.roleKey, {
        roleKey: a.roleKey,
        roleLabel: a.roleLabel || a.roleKey,
        defaultTemplateId: "crm-teal-portal",
        isBuiltInRole: false,
      });
    }
  }
  return Array.from(map.values());
}

// Public / session read-only endpoint returning effective design tokens + layout for current role
exports.getActiveDashboardDesign = catchAsync(async (req, res) => {
  await ensureSeededDesignSystem();
  const effectiveRoleKey = await resolveOptionalSessionRole(req);
  const resolved = await resolveActiveDesignForRole(effectiveRoleKey);

  res.status(200).json({
    success: true,
    data: {
      roleKey: resolved.roleKey,
      assignmentId: resolved.assignmentId,
      assignedAt: resolved.assignedAt,
      template: resolved.template,
    },
  });
});

exports.getDesignRegistry = catchAsync(async (req, res) => {
  await ensureSeededDesignSystem();
  const roles = await getSupportedRoleList();
  res.status(200).json({
    success: true,
    data: {
      layouts: REGISTERED_LAYOUTS,
      roles,
      fonts: ALLOWED_FONTS,
    },
  });
});

exports.getDesignOverview = catchAsync(async (req, res) => {
  await ensureSeededDesignSystem();
  const [templates, assignments, roles, recentLogs] = await Promise.all([
    DASHBOARD_TEMPLATE.find().sort({ updatedAt: -1 }).lean(),
    ROLE_DASHBOARD_ASSIGNMENT.find({ isActive: true }).lean(),
    getSupportedRoleList(),
    DESIGN_AUDIT_LOG.find().sort({ CreatedAt: -1 }).limit(10).lean(),
  ]);

  const templateMap = new Map(templates.map((t) => [t.templateId, t]));
  const assignedTemplateIds = new Set(assignments.map((a) => a.templateId));

  const roleAssignments = roles.map((r) => {
    const assign = assignments.find((a) => a.roleKey === r.roleKey);
    const tpl = assign ? templateMap.get(assign.templateId) : null;
    return {
      roleKey: r.roleKey,
      roleLabel: assign?.roleLabel || r.roleLabel,
      isBuiltInRole: Boolean(r.isBuiltInRole),
      templateId: assign?.templateId || r.defaultTemplateId,
      templateName: tpl?.name || "Default Fallback",
      templateStatus: tpl?.status || "ACTIVE",
      layoutType: tpl?.layoutType || "emerald-sidebar",
      primaryColor: tpl?.themeConfiguration?.colors?.primary || "#1f7a4d",
      assignedAt: assign?.assignedAt || null,
    };
  });

  res.status(200).json({
    success: true,
    data: {
      stats: {
        totalTemplates: templates.length,
        activeTemplates: templates.filter((t) => t.status === "ACTIVE").length,
        inactiveTemplates: templates.filter((t) => t.status === "INACTIVE").length,
        totalSupportedRoles: roles.length,
        assignedTemplatesCount: assignedTemplateIds.size,
      },
      recentlyUpdatedTemplates: templates.slice(0, 5),
      roleAssignments,
      recentLogs,
    },
  });
});

exports.listTemplates = catchAsync(async (req, res) => {
  await ensureSeededDesignSystem();
  const { search = "", status = "", category = "", layoutType = "", role = "", sort = "updatedAt" } =
    req.query;

  const query = {};
  if (["ACTIVE", "INACTIVE"].includes(status)) query.status = status;
  if (category) query.category = category;
  if (layoutType) query.layoutType = layoutType;
  if (role) query.compatibleRoles = normalizeRoleKey(role);
  if (search.trim()) {
    const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    query.$or = [{ name: rx }, { templateId: rx }, { description: rx }];
  }

  let sortObj = { updatedAt: -1 };
  if (sort === "name") sortObj = { name: 1 };
  if (sort === "createdAt") sortObj = { createdAt: -1 };
  if (sort === "version") sortObj = { version: -1 };

  const [templates, assignments] = await Promise.all([
    DASHBOARD_TEMPLATE.find(query).sort(sortObj).lean(),
    ROLE_DASHBOARD_ASSIGNMENT.find({ isActive: true }).lean(),
  ]);

  const enriched = templates.map((tpl) => ({
    ...tpl,
    assignedRoles: assignments
      .filter((a) => a.templateId === tpl.templateId)
      .map((a) => ({ roleKey: a.roleKey, roleLabel: a.roleLabel })),
  }));

  res.status(200).json({
    success: true,
    data: enriched,
  });
});

exports.getTemplateById = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const tpl = await DASHBOARD_TEMPLATE.findOne({ templateId }).lean();
  if (!tpl) {
    return next(new AppError("Dashboard template not found.", 404));
  }

  const assignments = await ROLE_DASHBOARD_ASSIGNMENT.find({
    templateId: tpl.templateId,
    isActive: true,
  }).lean();

  res.status(200).json({
    success: true,
    data: {
      ...tpl,
      assignedRoles: assignments.map((a) => ({ roleKey: a.roleKey, roleLabel: a.roleLabel })),
    },
  });
});

exports.createTemplate = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const { error, value } = validateAndSanitizeTemplateInput(req.body);
  if (error) return next(new AppError(error, 400));

  const exists = await DASHBOARD_TEMPLATE.findOne({ templateId: value.templateId }).lean();
  if (exists) {
    return next(new AppError(`Template ID "${value.templateId}" already exists.`, 409));
  }

  const created = await DASHBOARD_TEMPLATE.create({
    ...value,
    isBuiltIn: false,
    version: 1,
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });

  await TEMPLATE_VERSION.create({
    templateId: created.templateId,
    version: 1,
    snapshot: toTemplateSnapshot(created),
    changeDescription: stripHtml(req.body.changeDescription || "Initial template created", 200),
    updatedBy: req.user._id,
  });

  await logDesignAudit(req.user, "TEMPLATE_CREATED", {
    templateId: created.templateId,
    details: { name: created.name, layoutType: created.layoutType },
  });

  res.status(201).json({
    success: true,
    message: "Dashboard template created successfully.",
    data: created,
  });
});

exports.updateTemplate = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const existing = await DASHBOARD_TEMPLATE.findOne({ templateId });
  if (!existing) {
    return next(new AppError("Dashboard template not found.", 404));
  }

  const { error, value } = validateAndSanitizeTemplateInput(req.body, {
    isUpdate: true,
    existing,
  });
  if (error) return next(new AppError(error, 400));

  const nextVersion = (existing.version || 1) + 1;
  existing.name = value.name;
  existing.description = value.description;
  existing.category = value.category;
  existing.layoutType = value.layoutType;
  existing.status = value.status;
  existing.compatibleRoles = value.compatibleRoles;
  existing.themeConfiguration = value.themeConfiguration;
  existing.layoutConfiguration = value.layoutConfiguration;
  existing.componentConfiguration = value.componentConfiguration;
  existing.version = nextVersion;
  existing.updatedBy = req.user._id;

  await existing.save();

  await TEMPLATE_VERSION.create({
    templateId: existing.templateId,
    version: nextVersion,
    snapshot: toTemplateSnapshot(existing),
    changeDescription: stripHtml(
      req.body.changeDescription || `Updated template configuration (v${nextVersion})`,
      200
    ),
    updatedBy: req.user._id,
  });

  const impactedAssignments = await ROLE_DASHBOARD_ASSIGNMENT.find({
    templateId: existing.templateId,
    isActive: true,
  }).lean();

  invalidateDesignCache();
  for (const assign of impactedAssignments) {
    emitDesignUpdate(req, {
      roleKey: assign.roleKey,
      templateId: existing.templateId,
      version: existing.version,
      reason: "template_updated",
    });
  }

  await logDesignAudit(req.user, "TEMPLATE_UPDATED", {
    templateId: existing.templateId,
    details: { version: nextVersion, name: existing.name },
  });

  res.status(200).json({
    success: true,
    message: "Dashboard template updated successfully.",
    data: existing,
  });
});

exports.duplicateTemplate = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const source = await DASHBOARD_TEMPLATE.findOne({ templateId }).lean();
  if (!source) {
    return next(new AppError("Source template not found.", 404));
  }

  const requestedId = stripHtml(req.body?.templateId || "", 60)
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let newId = requestedId || `${source.templateId}-copy`;
  const existingConflict = await DASHBOARD_TEMPLATE.findOne({ templateId: newId }).lean();
  if (existingConflict) {
    newId = `${source.templateId}-copy-${Date.now().toString(36).slice(-4)}`;
  }

  const newName = stripHtml(req.body?.name || `${source.name} (Copy)`, 100);
  const created = await DASHBOARD_TEMPLATE.create({
    templateId: newId,
    name: newName,
    description: source.description,
    category: source.category,
    layoutType: source.layoutType,
    isBuiltIn: false,
    status: "ACTIVE",
    version: 1,
    compatibleRoles: [...(source.compatibleRoles || [])],
    themeConfiguration: source.themeConfiguration,
    layoutConfiguration: source.layoutConfiguration,
    componentConfiguration: source.componentConfiguration,
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });

  await TEMPLATE_VERSION.create({
    templateId: created.templateId,
    version: 1,
    snapshot: toTemplateSnapshot(created),
    changeDescription: `Duplicated from ${source.templateId}`,
    updatedBy: req.user._id,
  });

  await logDesignAudit(req.user, "TEMPLATE_DUPLICATED", {
    templateId: created.templateId,
    details: { sourceTemplateId: source.templateId },
  });

  res.status(201).json({
    success: true,
    message: "Template duplicated successfully.",
    data: created,
  });
});

exports.toggleTemplateStatus = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const existing = await DASHBOARD_TEMPLATE.findOne({ templateId });
  if (!existing) {
    return next(new AppError("Dashboard template not found.", 404));
  }

  const nextStatus =
    req.body?.status && ["ACTIVE", "INACTIVE"].includes(req.body.status)
      ? req.body.status
      : existing.status === "ACTIVE"
      ? "INACTIVE"
      : "ACTIVE";

  existing.status = nextStatus;
  existing.updatedBy = req.user._id;
  await existing.save();

  invalidateDesignCache();
  const impactedAssignments = await ROLE_DASHBOARD_ASSIGNMENT.find({
    templateId: existing.templateId,
    isActive: true,
  }).lean();
  for (const assign of impactedAssignments) {
    emitDesignUpdate(req, {
      roleKey: assign.roleKey,
      templateId: existing.templateId,
      version: existing.version,
      reason: "template_status_changed",
    });
  }

  await logDesignAudit(
    req.user,
    nextStatus === "ACTIVE" ? "TEMPLATE_ACTIVATED" : "TEMPLATE_DEACTIVATED",
    { templateId: existing.templateId }
  );

  res.status(200).json({
    success: true,
    message: `Template ${nextStatus === "ACTIVE" ? "activated" : "deactivated"} successfully.`,
    data: existing,
  });
});

exports.deleteTemplate = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const existing = await DASHBOARD_TEMPLATE.findOne({ templateId });
  if (!existing) {
    return next(new AppError("Dashboard template not found.", 404));
  }

  const activeAssignments = await ROLE_DASHBOARD_ASSIGNMENT.find({
    templateId: existing.templateId,
    isActive: true,
  }).lean();

  if (activeAssignments.length > 0) {
    const roleNames = activeAssignments.map((a) => a.roleLabel || a.roleKey).join(", ");
    return next(
      new AppError(
        `Cannot delete assigned template. Reassign these roles first: ${roleNames}`,
        409
      )
    );
  }

  if (existing.isBuiltIn) {
    return next(
      new AppError(
        "Built-in default templates cannot be deleted. You can deactivate or customize them instead.",
        400
      )
    );
  }

  await DASHBOARD_TEMPLATE.deleteOne({ _id: existing._id });
  await TEMPLATE_VERSION.deleteMany({ templateId: existing.templateId });
  invalidateDesignCache();

  await logDesignAudit(req.user, "TEMPLATE_DELETED", {
    templateId: existing.templateId,
    details: { name: existing.name },
  });

  res.status(200).json({
    success: true,
    message: "Template deleted successfully.",
  });
});

exports.restoreTemplateDefault = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const existing = await DASHBOARD_TEMPLATE.findOne({ templateId });
  if (!existing) {
    return next(new AppError("Dashboard template not found.", 404));
  }

  const builtIn = BUILT_IN_TEMPLATES.find((b) => b.templateId === existing.templateId);
  if (!builtIn) {
    return next(new AppError("Only built-in templates have factory defaults to restore.", 400));
  }

  const nextVersion = (existing.version || 1) + 1;
  existing.name = builtIn.name;
  existing.description = builtIn.description;
  existing.category = builtIn.category;
  existing.layoutType = builtIn.layoutType;
  existing.status = "ACTIVE";
  existing.compatibleRoles = [...builtIn.compatibleRoles];
  existing.themeConfiguration = builtIn.themeConfiguration;
  existing.layoutConfiguration = builtIn.layoutConfiguration;
  existing.componentConfiguration = builtIn.componentConfiguration;
  existing.version = nextVersion;
  existing.updatedBy = req.user._id;
  await existing.save();

  await TEMPLATE_VERSION.create({
    templateId: existing.templateId,
    version: nextVersion,
    snapshot: toTemplateSnapshot(existing),
    changeDescription: "Restored built-in default configuration",
    updatedBy: req.user._id,
  });

  invalidateDesignCache();
  emitDesignUpdate(req, {
    templateId: existing.templateId,
    version: existing.version,
    reason: "template_default_restored",
  });

  await logDesignAudit(req.user, "TEMPLATE_DEFAULT_RESTORED", {
    templateId: existing.templateId,
    details: { version: nextVersion },
  });

  res.status(200).json({
    success: true,
    message: "Template restored to default configuration.",
    data: existing,
  });
});

exports.getTemplateVersions = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const tpl = await DASHBOARD_TEMPLATE.findOne({ templateId }).lean();
  if (!tpl) {
    return next(new AppError("Dashboard template not found.", 404));
  }

  const versions = await TEMPLATE_VERSION.find({ templateId })
    .populate("updatedBy", "Name Email Role")
    .sort({ version: -1 })
    .lean();

  res.status(200).json({
    success: true,
    data: versions,
  });
});

exports.restoreTemplateVersion = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const templateId = String(req.params.templateId || "").toLowerCase();
  const versionNum = Number(req.params.version);
  const existing = await DASHBOARD_TEMPLATE.findOne({ templateId });
  if (!existing) {
    return next(new AppError("Dashboard template not found.", 404));
  }

  const targetVersion = await TEMPLATE_VERSION.findOne({ templateId, version: versionNum }).lean();
  if (!targetVersion?.snapshot) {
    return next(new AppError("Requested template version was not found.", 404));
  }

  const snap = targetVersion.snapshot;
  const nextVersion = (existing.version || 1) + 1;

  existing.name = snap.name || existing.name;
  existing.description = snap.description ?? existing.description;
  existing.category = snap.category || existing.category;
  existing.layoutType = snap.layoutType || existing.layoutType;
  existing.status = snap.status || "ACTIVE";
  existing.compatibleRoles = snap.compatibleRoles || existing.compatibleRoles;
  existing.themeConfiguration = snap.themeConfiguration;
  existing.layoutConfiguration = snap.layoutConfiguration;
  existing.componentConfiguration = snap.componentConfiguration;
  existing.version = nextVersion;
  existing.updatedBy = req.user._id;
  await existing.save();

  await TEMPLATE_VERSION.create({
    templateId: existing.templateId,
    version: nextVersion,
    snapshot: toTemplateSnapshot(existing),
    changeDescription: `Restored from v${versionNum}`,
    updatedBy: req.user._id,
  });

  invalidateDesignCache();
  emitDesignUpdate(req, {
    templateId: existing.templateId,
    version: nextVersion,
    reason: "template_version_restored",
  });

  await logDesignAudit(req.user, "TEMPLATE_VERSION_RESTORED", {
    templateId: existing.templateId,
    details: { restoredFromVersion: versionNum, newVersion: nextVersion },
  });

  res.status(200).json({
    success: true,
    message: `Restored template version v${versionNum} as v${nextVersion}.`,
    data: existing,
  });
});

exports.listRoleAssignments = catchAsync(async (req, res) => {
  await ensureSeededDesignSystem();
  const [roles, assignments, templates] = await Promise.all([
    getSupportedRoleList(),
    ROLE_DASHBOARD_ASSIGNMENT.find({ isActive: true }).populate("assignedBy", "Name Email").lean(),
    DASHBOARD_TEMPLATE.find().sort({ name: 1 }).lean(),
  ]);

  const templateMap = new Map(templates.map((t) => [t.templateId, t]));

  const items = roles.map((r) => {
    const assign = assignments.find((a) => a.roleKey === r.roleKey);
    const currentTemplate = assign
      ? templateMap.get(assign.templateId) || getDefaultTemplateForRole(r.roleKey)
      : getDefaultTemplateForRole(r.roleKey);

    const compatibleTemplates = templates.filter(
      (t) =>
        t.status === "ACTIVE" &&
        (!Array.isArray(t.compatibleRoles) ||
          t.compatibleRoles.length === 0 ||
          t.compatibleRoles.includes(r.roleKey))
    );

    return {
      roleKey: r.roleKey,
      roleLabel: assign?.roleLabel || r.roleLabel,
      isBuiltInRole: Boolean(r.isBuiltInRole),
      defaultTemplateId: r.defaultTemplateId,
      assignmentId: assign?._id || null,
      assignedAt: assign?.assignedAt || null,
      assignedBy: assign?.assignedBy || null,
      assignedTemplateId: assign?.templateId || r.defaultTemplateId,
      assignedTemplate: currentTemplate,
      compatibleTemplates,
    };
  });

  res.status(200).json({
    success: true,
    data: items,
  });
});

exports.assignTemplateToRole = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const roleKey = normalizeRoleKey(req.params.roleKey);
  const templateId = String(req.body?.templateId || "").toLowerCase().trim();

  if (!roleKey || !templateId) {
    return next(new AppError("Role key and templateId are required.", 400));
  }

  const template = await DASHBOARD_TEMPLATE.findOne({ templateId }).lean();
  if (!template) {
    return next(new AppError("Selected template does not exist.", 404));
  }

  if (template.status !== "ACTIVE") {
    return next(new AppError("Inactive templates cannot be assigned to a role.", 400));
  }

  if (
    Array.isArray(template.compatibleRoles) &&
    template.compatibleRoles.length > 0 &&
    !template.compatibleRoles.includes(roleKey)
  ) {
    return next(
      new AppError(
        `Template "${template.name}" is not configured as compatible with role "${roleKey}".`,
        400
      )
    );
  }

  const roles = await getSupportedRoleList();
  const roleMeta = roles.find((r) => r.roleKey === roleKey);
  const roleLabel = stripHtml(req.body?.roleLabel || roleMeta?.roleLabel || roleKey, 80);

  await ROLE_DASHBOARD_ASSIGNMENT.updateMany(
    { roleKey, isActive: true },
    { $set: { isActive: false } }
  );

  const created = await ROLE_DASHBOARD_ASSIGNMENT.create({
    roleKey,
    roleLabel,
    templateId: template.templateId,
    templateRef: template._id,
    isActive: true,
    assignedBy: req.user._id,
    assignedAt: new Date(),
  });

  invalidateDesignCache(roleKey);
  emitDesignUpdate(req, {
    roleKey,
    templateId: template.templateId,
    version: template.version,
    reason: "role_assigned",
  });

  await logDesignAudit(req.user, "ROLE_ASSIGNED", {
    roleKey,
    templateId: template.templateId,
    details: { templateName: template.name, roleLabel },
  });

  res.status(200).json({
    success: true,
    message: `Assigned "${template.name}" to ${roleLabel}.`,
    data: created,
  });
});

exports.restoreRoleDefault = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const roleKey = normalizeRoleKey(req.params.roleKey);
  const defaultDef = getDefaultTemplateForRole(roleKey);
  if (!defaultDef) {
    return next(new AppError("Default template for this role is unavailable.", 404));
  }

  let template = await DASHBOARD_TEMPLATE.findOne({ templateId: defaultDef.templateId });
  if (template && template.status !== "ACTIVE") {
    template.status = "ACTIVE";
    await template.save();
  }

  const roleMeta = REGISTERED_ROLES.find((r) => r.roleKey === roleKey);
  const roleLabel = roleMeta?.roleLabel || roleKey;

  await ROLE_DASHBOARD_ASSIGNMENT.updateMany(
    { roleKey, isActive: true },
    { $set: { isActive: false } }
  );

  const created = await ROLE_DASHBOARD_ASSIGNMENT.create({
    roleKey,
    roleLabel,
    templateId: defaultDef.templateId,
    templateRef: template?._id || null,
    isActive: true,
    assignedBy: req.user._id,
    assignedAt: new Date(),
  });

  invalidateDesignCache(roleKey);
  emitDesignUpdate(req, {
    roleKey,
    templateId: defaultDef.templateId,
    version: template?.version || 1,
    reason: "role_default_restored",
  });

  await logDesignAudit(req.user, "ROLE_DEFAULT_RESTORED", {
    roleKey,
    templateId: defaultDef.templateId,
  });

  res.status(200).json({
    success: true,
    message: `Restored default dashboard design for ${roleLabel}.`,
    data: created,
  });
});

exports.registerCustomRole = catchAsync(async (req, res, next) => {
  await ensureSeededDesignSystem();
  const rawKey = stripHtml(req.body?.roleKey || "", 40)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "");
  const roleLabel = stripHtml(req.body?.roleLabel || "", 80);
  const templateId = String(req.body?.templateId || "crm-teal-portal").toLowerCase().trim();

  if (!rawKey || !roleLabel) {
    return next(new AppError("Both roleKey and roleLabel are required.", 400));
  }

  const existingAssign = await ROLE_DASHBOARD_ASSIGNMENT.findOne({
    roleKey: rawKey,
    isActive: true,
  }).lean();
  if (existingAssign || REGISTERED_ROLES.some((r) => r.roleKey === rawKey)) {
    return next(new AppError(`Role "${rawKey}" is already registered.`, 409));
  }

  const tpl = await DASHBOARD_TEMPLATE.findOne({ templateId, status: "ACTIVE" });
  if (!tpl) {
    return next(new AppError("Selected active template not found.", 404));
  }

  if (!tpl.compatibleRoles.includes(rawKey)) {
    tpl.compatibleRoles.push(rawKey);
    await tpl.save();
  }

  const created = await ROLE_DASHBOARD_ASSIGNMENT.create({
    roleKey: rawKey,
    roleLabel,
    templateId: tpl.templateId,
    templateRef: tpl._id,
    isActive: true,
    assignedBy: req.user._id,
    assignedAt: new Date(),
  });

  invalidateDesignCache(rawKey);
  await logDesignAudit(req.user, "ROLE_REGISTERED", {
    roleKey: rawKey,
    templateId: tpl.templateId,
    details: { roleLabel },
  });

  res.status(201).json({
    success: true,
    message: `Role "${roleLabel}" registered and assigned "${tpl.name}".`,
    data: created,
  });
});

exports.getDesignAuditLogs = catchAsync(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const logs = await DESIGN_AUDIT_LOG.find().sort({ CreatedAt: -1 }).limit(limit).lean();
  res.status(200).json({
    success: true,
    data: logs,
  });
});
