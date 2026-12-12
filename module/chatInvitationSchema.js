const mongoose = require("mongoose");

const chatInvitationSchema = new mongoose.Schema(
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
    receiverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    invitationType: {
      type: String,
      enum: ["PRIVATE_CHAT", "GROUP_CHAT", "TICKET_COLLABORATION"],
      required: true,
    },
    status: {
      type: String,
      enum: ["PENDING", "ACCEPTED", "REJECTED", "CANCELLED"],
      default: "PENDING",
    },
    relatedTicket: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TICKET",
      default: null,
    },
    message: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    respondedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

chatInvitationSchema.index(
  { conversationId: 1, receiverId: 1 },
  { unique: true, partialFilterExpression: { status: "PENDING" } }
);
chatInvitationSchema.index({ receiverId: 1, status: 1, createdAt: -1 });
chatInvitationSchema.index({ senderId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model("CHAT_INVITATION", chatInvitationSchema);
