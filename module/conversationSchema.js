const mongoose = require("mongoose");

const participantSubSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    role: {
      type: String,
      enum: ["admin", "member"],
      default: "member",
    },
    status: {
      type: String,
      enum: ["PENDING", "ACCEPTED", "REJECTED", "LEFT", "REMOVED"],
      default: "PENDING",
    },
    joinedAt: {
      type: Date,
      default: null,
    },
    historyVisibleFrom: {
      type: Date,
      default: null,
    },
    lastReadAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const conversationSchema = new mongoose.Schema(
  {
    conversationType: {
      type: String,
      enum: ["PRIVATE", "GROUP", "TICKET_COLLABORATION"],
      required: true,
    },
    privateKey: {
      type: String,
      default: undefined,
    },
    name: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    description: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    avatar: {
      type: String,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    participants: {
      type: [participantSubSchema],
      default: [],
    },
    shareHistoryWithNewMembers: {
      type: Boolean,
      default: false,
    },
    relatedTicket: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TICKET",
      default: null,
    },
    status: {
      type: String,
      enum: ["PENDING", "ACTIVE", "ARCHIVED"],
      default: "ACTIVE",
    },
    lastMessage: {
      messageId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "CHAT_MESSAGE",
        default: null,
      },
      senderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "USER",
        default: null,
      },
      senderName: {
        type: String,
        default: "",
      },
      content: {
        type: String,
        default: "",
      },
      messageType: {
        type: String,
        default: "TEXT",
      },
      createdAt: {
        type: Date,
        default: null,
      },
    },
  },
  { timestamps: true }
);

conversationSchema.index(
  { privateKey: 1 },
  {
    unique: true,
    partialFilterExpression: { privateKey: { $type: "string" } },
  }
);
conversationSchema.index({ conversationType: 1, updatedAt: -1 });
conversationSchema.index({ "participants.userId": 1, "participants.status": 1, updatedAt: -1 });
conversationSchema.index({ relatedTicket: 1 });

module.exports = mongoose.model("CONVERSATION", conversationSchema);
