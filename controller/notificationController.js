const mongoose = require("mongoose");
const NOTIFICATION = require("../module/notificationSchema");
const AppError = require("../utils/AppError");

// GET /api/notifications
const getMyNotifications = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    const notifications = await NOTIFICATION.find({ RecipientId: userId })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();

    const unreadCount = notifications.reduce(
      (sum, item) => sum + (item.IsRead ? 0 : 1),
      0
    );

    return res.status(200).json({
      success: true,
      notifications,
      unreadCount,
    });
  } catch (error) {
    return next(error);
  }
};

// PATCH /api/notifications/:id/read
const markNotificationRead = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return next(new AppError("Invalid notification ID.", 400));
    }

    const updated = await NOTIFICATION.findOneAndUpdate(
      { _id: id, RecipientId: req.user._id },
      { $set: { IsRead: true, ReadAt: new Date() } },
      { new: true }
    );

    if (!updated) {
      return next(new AppError("Notification not found.", 404));
    }

    return res.status(200).json({
      success: true,
      notification: updated,
    });
  } catch (error) {
    return next(error);
  }
};

// PATCH /api/notifications/read-all
const markAllNotificationsRead = async (req, res, next) => {
  try {
    await NOTIFICATION.updateMany(
      { RecipientId: req.user._id, IsRead: false },
      { $set: { IsRead: true, ReadAt: new Date() } }
    );

    return res.status(200).json({
      success: true,
      message: "All notifications marked as read.",
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getMyNotifications,
  markNotificationRead,
  markAllNotificationsRead,
};
