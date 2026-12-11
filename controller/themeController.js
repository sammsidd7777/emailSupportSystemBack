const THEME = require("../module/themeSchema");
const AppError = require("../utils/AppError");
const { DEFAULT_THEME, validateTheme, toThemeResponse } = require("../utils/themeConfig");

// GET /api/theme (public)
// Every visitor and every role needs the palette, including the login page.
const getTheme = async (req, res, next) => {
  try {
    const doc = await THEME.findOne({ Key: "singleton" }).lean();

    res.set("Cache-Control", "no-cache");

    if (!doc) {
      return res.status(200).json({ ...DEFAULT_THEME, updatedAt: null, updatedBy: null });
    }

    return res.status(200).json(toThemeResponse(doc));
  } catch (error) {
    return next(error);
  }
};

// PUT /api/admin/theme (protect + authorize("admin") in the route)
const updateTheme = async (req, res, next) => {
  try {
    const { value, error } = validateTheme(req.body);

    if (error) {
      return next(new AppError(error, 400));
    }

    const doc = await THEME.findOneAndUpdate(
      { Key: "singleton" },
      {
        $set: {
          Mode: value.mode,
          Roles: value.roles,
          UpdatedBy: req.user._id,
        },
      },
      {
        upsert: true,
        new: true,
        runValidators: true,
        setDefaultsOnInsert: true,
      }
    ).lean();

    return res.status(200).json(toThemeResponse(doc));
  } catch (error) {
    return next(error);
  }
};

module.exports = { getTheme, updateTheme };
