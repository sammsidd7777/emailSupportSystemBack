const express = require("express");
const { getTheme } = require("../controller/themeController");

// Mounted at /api/theme. Public read only.
// The admin write lives in adminRoute.js, which is mounted at /api/admin.
const router = express.Router();

router.get("/", getTheme);

module.exports = router;
