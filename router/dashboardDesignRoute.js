const express = require("express");
const {
  getActiveDashboardDesign,
  getDesignRegistry,
  getDesignOverview,
  listTemplates,
  getTemplateById,
  createTemplate,
  updateTemplate,
  duplicateTemplate,
  toggleTemplateStatus,
  deleteTemplate,
  restoreTemplateDefault,
  getTemplateVersions,
  restoreTemplateVersion,
  listRoleAssignments,
  assignTemplateToRole,
  restoreRoleDefault,
  registerCustomRole,
  getDesignAuditLogs,
} = require("../controller/dashboardDesignController");
const { protect, authorize, requireDirectUser } = require("../middleware/authMiddleware");

const publicRouter = express.Router();
publicRouter.get("/active", getActiveDashboardDesign);

const adminRouter = express.Router();
adminRouter.use(protect, authorize("admin"), requireDirectUser);

adminRouter.get("/overview", getDesignOverview);
adminRouter.get("/registry", getDesignRegistry);
adminRouter.get("/templates", listTemplates);
adminRouter.post("/templates", createTemplate);
adminRouter.get("/templates/:templateId", getTemplateById);
adminRouter.put("/templates/:templateId", updateTemplate);
adminRouter.post("/templates/:templateId/duplicate", duplicateTemplate);
adminRouter.patch("/templates/:templateId/status", toggleTemplateStatus);
adminRouter.delete("/templates/:templateId", deleteTemplate);
adminRouter.post("/templates/:templateId/restore-default", restoreTemplateDefault);
adminRouter.get("/templates/:templateId/versions", getTemplateVersions);
adminRouter.post("/templates/:templateId/versions/:version/restore", restoreTemplateVersion);

adminRouter.get("/assignments", listRoleAssignments);
adminRouter.put("/assignments/:roleKey", assignTemplateToRole);
adminRouter.post("/assignments/:roleKey/restore-default", restoreRoleDefault);
adminRouter.post("/roles", registerCustomRole);
adminRouter.get("/audit-logs", getDesignAuditLogs);

module.exports = {
  publicDashboardDesignRouter: publicRouter,
  adminDashboardDesignRouter: adminRouter,
};
