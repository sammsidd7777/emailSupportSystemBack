const mongoose = require("mongoose");

const attachmentSubSchema = new mongoose.Schema(
  {
    url: {
      type: String,
      required: true,
    },
    fileName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255,
    },
    mimeType: {
      type: String,
      required: true,
      trim: true,
    },
    size: {
      type: Number,
      default: 0,
    },
  },
  { _id: false }
);

const chatMessageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CONVERSATION",
      required: true,
    },
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    messageType: {
      type: String,
      enum: ["TEXT", "FILE", "IMAGE", "AUDIO", "SYSTEM"],
      default: "TEXT",
    },
    content: {
      type: String,
      trim: true,
      maxlength: 4000,
      default: "",
    },
    attachments: {
      type: [attachmentSubSchema],
      default: [],
    },
    replyTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CHAT_MESSAGE",
      default: null,
    },
    deliveredTo: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "USER" },
        deliveredAt: { type: Date, default: Date.now },
        _id: false,
      },
    ],
    readBy: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "USER" },
        readAt: { type: Date, default: Date.now },
        _id: false,
      },
    ],
    clientMessageId: {
      type: String,
      default: undefined,
    },
    editedAt: {
      type: Date,
      default: null,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

chatMessageSchema.index({ conversationId: 1, createdAt: 1 });
chatMessageSchema.index(
  { conversationId: 1, senderId: 1, clientMessageId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: "string" } },
  }
);

module.exports = mongoose.model("CHAT_MESSAGE", chatMessageSchema);
