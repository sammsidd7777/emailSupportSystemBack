const AppError = require("../utils/AppError");
const USER = require("../module/userSchema");
const TICKET = require("../module/ticketSchema");
const TICKETMESSAGE = require("../module/ticketMessageSchema");
const mongoose = require("mongoose");
const sendEmail = require("../utils/email");

const {
  createAgentAssignmentEmail,
  createCustomerAssignmentEmail,
} = require("../utils/emailTemplates");
const sendPushNotification = require("../utils/sendPushNotification");
const { computeAgentAvailability } = require("../utils/agentAvailability");
const {
  recordTicketHistoryEvent,
  emitTicketSocketUpdate,
  safeNotifyTicketUser,
} = require("../utils/ticketHistoryHelper");


const createTicket = async (req, res, next) => {
  try {
    const { Subject, Description, Priority } = req.body;

    console.log(Subject, Description, Priority, "datacoming");
    const id = req.user?._id;

    // 1. Validate required fields
    if (!Subject || !Description || !Priority) {
      return next(new AppError("Some details are missing", 400));
    }

    // 2. Find logged-in user
    const user = await USER.findById(id);

    if (!user) {
      return next(new AppError("User not found", 404));
    }

    // 3. Generate unique sequential ticket number (safe against deletions)
    const latestTicket = await TICKET.findOne()
      .sort({ createdAt: -1 })
      .select("TicketNumber")
      .lean();
    const lastNumMatch = String(latestTicket?.TicketNumber || "").match(/(\d+)$/);
    const nextNum = lastNumMatch
      ? Math.max(10001, Number(lastNumMatch[1]) + 1)
      : 10001 + (await TICKET.countDocuments());
    const TicketNum = `TKT-${nextNum}`;

    // 4. Create ticket in MongoDB
    const ticket = await TICKET.create({
      TicketNumber: TicketNum,
      Subject,
      Description,
      Priority,
      RequesterId: id,
      RequesterEmail: user.Email,
      Assigned: false,
      Status: "open",
    });

    await recordTicketHistoryEvent({
      ticketId: ticket._id,
      actionType: "TICKET_CREATED",
      fromAgentId: id,
      toAgentId: null,
      fromRole: user.Role || "customer",
      toRole: "system",
      performedBy: id,
      reason: "Customer created ticket",
      priorityLevel: Priority,
      previousStatus: null,
      newStatus: "open",
      timestamp: ticket.createdAt || new Date(),
    });

    // The ticket is already saved. A push failure must not undo it.
sendPushNotification({
  title: "New Support Ticket",
  body: `Ticket ${ticket.TicketNumber || ticket._id} has been created.`,
  url: "/admin/tickets",
  ticketId: String(ticket._id),
}).catch((error) => {
  console.error("Ticket push notification failed:", error);
});

 const newMessage = await TICKETMESSAGE.create({
  TicketId: ticket._id,
  TicketNumber: TicketNum,
  Messages: [
    {
      SenderId: req.user._id,
      SenderEmail: req.user.Email,
      SenderRole: req.user.Role,
      Body: Description,
      Source: "web",
      Type: "public",
    },
  ],
});

    // 5. Send response
    return res.status(201).json({
      success: true,
      message: "Ticket created successfully",
      ticket,
      newMessage,
    });
  } catch (error) {
    return next(error);
  }
};

const myTicketList = async (req, res, next) => {
  try {
    // 1. Get logged-in user ID
    const id = req.user?._id;

    console.log(req.user, "myTicketlist");

    // 2. Find user
    const user = await USER.findById(id);

    if (!user) {
      return next(new AppError("User not found", 404));
    }

    // 3. Find tickets created by this user
    const List = await TICKET.find({
      $or: [{ RequesterId: id }, { RequesterEmail: user.Email }],
    }).sort({ createdAt: -1 });

    // 4. Check if tickets exist
    if (List.length === 0) {
      return res.status(200).json({
        success: true,
        message: "You have not created any tickets yet",
        tickets: [],
      });
    }

    // 5. Send response
    return res.status(200).json({
      success: true,
      message: "Tickets fetched successfully",
      tickets: List,
    });
  } catch (error) {
    return next(error);
  }
};




const getTicketById = async (req, res, next) => {
  try {
    const { id } = req.params;

    // 1. Fetch ticket
    const ticket = await TICKET.findById(id).lean();

    if (!ticket) {
      return next(new AppError("Ticket not found", 404));
    }

    // 2. Fetch all messages belonging to this ticket
    const messages = await TICKETMESSAGE.find({
      TicketId: ticket._id,
    })
      .sort({ createdAt: 1 })
      .lean();

    // 3. Return ticket and messages
    return res.status(200).json({
      success: true,
      message: "Ticket fetched successfully",
      ticket: {
        ...ticket,
        Messages: messages,
      },
    });
  } catch (error) {
    return next(error);
  }
};



const assignTicket = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const { agentId } = req.body;

    // Validate agent ID
    if (!agentId) {
      return next(new AppError("Agent ID is required", 400));
    }

    console.log("Assign ticket params:", { ticketId, agentId });

    // Find ticket
    const ticket = await TICKET.findById(ticketId);

    if (!ticket) {
      return next(new AppError("Ticket not found", 404));
    }

    // Validate selected agent & centralized availability eligibility
    const availability = await computeAgentAvailability(agentId);
    const agent = availability.user || (await USER.findById(agentId));

    if (!agent) {
      return next(new AppError("Agent not found", 404));
    }

    if (agent.Role !== "supportAgent") {
      return next(
        new AppError("Selected user is not a support agent", 403)
      );
    }

    if (agent.Status === false) {
      return next(
        new AppError("Cannot assign ticket to an inactive support agent", 400)
      );
    }

    if (!availability.eligibleForTickets) {
      return next(
        new AppError(
          availability.reason ||
            `Agent is unavailable (${availability.state}) and cannot receive tickets.`,
          409
        )
      );
    }

    // Validate ticket status
    const currentStatus = String(ticket.Status || "")
      .toLowerCase()
      .replace(/_/g, " ")
      .trim();

    if (["resolved", "closed"].includes(currentStatus)) {
      return next(
        new AppError(
          "Cannot assign a resolved or closed ticket",
          400
        )
      );
    }

    const previousAssignee = ticket.AssignedTo || null;
    const previousStatus = ticket.Status;

    // Atomic assignment guard prevents concurrent admins from overwriting each other
    const atomicFilter = {
      _id: ticket._id,
      Status: { $nin: ["resolved", "closed"] },
      ...(previousAssignee
        ? { AssignedTo: previousAssignee }
        : { $or: [{ AssignedTo: { $exists: false } }, { AssignedTo: null }] }),
    };

    const claimed = await TICKET.findOneAndUpdate(
      atomicFilter,
      {
        $set: {
          Status: "in_progress",
          AssignedTo: agent._id,
          Assigned: true,
          ...(!ticket.OriginalAssignedTo ? { OriginalAssignedTo: agent._id } : {}),
          ...(ticket.EscalationStatus === "ESCALATED_TO_ADMIN"
            ? { EscalationStatus: "RETURNED_TO_AGENT" }
            : {}),
        },
      },
      { new: true }
    );

    if (!claimed) {
      return next(
        new AppError(
          "Ticket assignment conflict: another admin updated this ticket concurrently.",
          409
        )
      );
    }

    // Race-condition protection: recheck availability immediately after assignment
    const postCheck = await computeAgentAvailability(agent._id);
    if (!postCheck.eligibleForTickets) {
      await TICKET.findOneAndUpdate(
        { _id: ticket._id, AssignedTo: agent._id },
        {
          $set: {
            AssignedTo: previousAssignee,
            Assigned: Boolean(previousAssignee),
            Status: previousAssignee ? previousStatus : "open",
          },
        }
      );
      return next(
        new AppError(
          postCheck.reason ||
            `Agent became unavailable (${postCheck.state}) during assignment.`,
          409
        )
      );
    }

    console.log("Ticket assigned successfully:", ticket._id);

    const isReassign = Boolean(previousAssignee) || ticket.EscalationStatus === "ESCALATED_TO_ADMIN";
    await recordTicketHistoryEvent({
      ticketId: ticket._id,
      actionType: isReassign ? "ADMIN_REASSIGNED" : "ADMIN_ASSIGNED",
      fromAgentId: previousAssignee || req.user?._id || null,
      toAgentId: agent._id,
      fromRole: previousAssignee ? "supportAgent" : "admin",
      toRole: "supportAgent",
      performedBy: req.user?._id || agent._id,
      reason:
        ticket.EscalationStatus === "ESCALATED_TO_ADMIN"
          ? "Admin reassigned escalated ticket"
          : isReassign
          ? "Admin reassigned ticket"
          : "Initial Admin ticket assignment",
      priorityLevel: claimed.Priority || ticket.Priority,
      previousStatus,
      newStatus: "in_progress",
    });

    const io = req.app?.get("io");
    await safeNotifyTicketUser({
      recipientId: agent._id,
      recipientRole: "supportAgent",
      type: isReassign ? "TICKET_ADMIN_REASSIGNED" : "TICKET_RECEIVED",
      title: `Ticket ${ticket.TicketNumber || ticket._id} Assigned`,
      message: `${req.user?.Name || "Admin"} assigned ticket ${ticket.TicketNumber || ticket._id} to you.`,
      actorId: req.user?._id || null,
      actorName: req.user?.Name || "Admin",
      metadata: { ticketId: String(ticket._id), ticketNumber: ticket.TicketNumber },
    });

    emitTicketSocketUpdate(io, {
      event: "ticket:ownership-changed",
      userIds: [previousAssignee, agent._id],
      broadcastToAll: true,
      payload: {
        ticketId: String(ticket._id),
        newOwnerId: String(agent._id),
        previousOwnerId: previousAssignee ? String(previousAssignee) : null,
      },
    });

    // Frontend dashboard URLs
    const frontendUrl = process.env.CLIENT_URL?.replace(/\/+$/, "");

    const agentDashboardUrl = frontendUrl
      ? `${frontendUrl}/agent/tickets/${ticket._id}`
      : null;

    const customerDashboardUrl = frontendUrl
      ? `${frontendUrl}/user/tickets/${ticket._id}`
      : null;

    // Prepare separate HTML emails
    const agentEmail = createAgentAssignmentEmail({
      agent,
      ticket,
      dashboardUrl: agentDashboardUrl || frontendUrl || "",
    });

    const customerEmail = createCustomerAssignmentEmail({
      ticket,
      dashboardUrl: customerDashboardUrl || frontendUrl || "",
    });

    // Send emails independently
    const emailResults = await Promise.allSettled([
      (async () => {
        if (!agent.Email) {
          throw new Error("Agent email is missing");
        }

        if (!agentDashboardUrl) {
          throw new Error("CLIENT_URL is missing");
        }

        return sendEmail({
          to: agent.Email,
          ...agentEmail,
        });
      })(),

      (async () => {
        if (!ticket.RequesterEmail) {
          throw new Error("Customer email is missing");
        }

        if (!customerDashboardUrl) {
          throw new Error("CLIENT_URL is missing");
        }

        return sendEmail({
          to: ticket.RequesterEmail,
          ...customerEmail,
        });
      })(),
    ]);

    // Log agent email result
    if (emailResults[0].status === "fulfilled") {
      console.log("Agent email sent successfully:", agent.Email);
    } else {
      console.error(
        "Agent email failed:",
        emailResults[0].reason?.message ||
          emailResults[0].reason
      );
    }

    // Log customer email result
    if (emailResults[1].status === "fulfilled") {
      console.log(
        "Customer email sent successfully:",
        ticket.RequesterEmail
      );
    } else {
      console.error(
        "Customer email failed:",
        emailResults[1].reason?.message ||
          emailResults[1].reason
      );
    }

    // Fetch updated ticket with agent details
    const updatedTicket = await TICKET.findById(ticket._id).populate(
      "AssignedTo",
      "Name Email AgentRole Role"
    );

    // Response
    return res.status(200).json({
      success: true,
      message: "Ticket assigned to agent successfully",
      ticket: updatedTicket,

      emailStatus: {
        agent:
          emailResults[0].status === "fulfilled"
            ? "sent"
            : "failed",

        customer:
          emailResults[1].status === "fulfilled"
            ? "sent"
            : "failed",
      },

      notificationsSent: emailResults.filter(
        (result) => result.status === "fulfilled"
      ).length,
    });
  } catch (error) {
    return next(error);
  }
};


const allTicket = async (req, res, next) => {
  try {
    // 1. Get logged-in user ID
    console.log(req?.user, "user");
    const id = req.user?._id || req?.user.id;

    if (!id) {
      return next(new AppError("User not authenticated", 401));
    }

    // 2. Find user
    const user = await USER.findById(id);

    if (!user) {
      return next(new AppError("User not found", 404));
    }

    let totalTicket = [];
    let assignTicket = [];
    let unAssinTicket = [];

    // 3. Admin can see all tickets
    if (user.Role === "admin") {
      totalTicket = await TICKET.find()
        .populate("AssignedTo", "Name Email AgentRole Role")
        .populate("RequesterId", "Name Email")
        .sort({ createdAt: -1 });

      assignTicket = totalTicket.filter((ticket) => ticket.AssignedTo);

      unAssinTicket = totalTicket.filter((ticket) => !ticket.AssignedTo);
    }

    // 4. Customer can see only their own tickets
    else if (user.Role === "customer") {
      totalTicket = await TICKET.find({
        RequesterId: id,
      })
        .populate("AssignedTo", "Name Email AgentRole Role")
        .populate("RequesterId", "Name Email")
        .sort({ createdAt: -1 });

      assignTicket = totalTicket.filter((ticket) => ticket.AssignedTo);

      unAssinTicket = totalTicket.filter((ticket) => !ticket.AssignedTo);
    }

    // 5. Support agent sees tickets assigned to them
    else if (user.Role === "supportAgent") {
      totalTicket = await TICKET.find({
        AssignedTo: id,
      })
        .populate("AssignedTo", "Name Email AgentRole Role")
        .populate("RequesterId", "Name Email")
        .sort({ createdAt: -1 });

      assignTicket = totalTicket;
      unAssinTicket = [];
    } else {
      return next(new AppError("Invalid user role", 403));
    }

    // 6. Response
    return res.status(200).json({
      success: true,
      totalCount: totalTicket.length,
      assignedCount: assignTicket.length,
      unassignedCount: unAssinTicket.length,
      totalTicket,
      assignTicket,
      unAssinTicket,
    });
  } catch (error) {
    return next(error);
  }
};

const unassignedTickets = async (req, res, next) => {
  try {
    // 1. Get logged-in user ID
    const id = req.user?._id;

    if (!id) {
      return next(new AppError("User not authenticated", 401));
    }

    const user = await USER.findById(id);

    if (!user) {
      return next(new AppError("User not found", 404));
    }

    const unassignedQuery = {
      $or: [{ AssignedTo: { $exists: false } }, { AssignedTo: null }],
      Status: { $nin: ["resolved", "closed"] },
    };

    // 2. Admin can see all active unassigned tickets
    let unAssinTicket = [];

    if (user.Role === "admin") {
      unAssinTicket = await TICKET.find(unassignedQuery)
        .populate("RequesterId", "Name Email")
        .sort({ createdAt: -1 });
    }

    // 3. Customer can see only their own unassigned tickets
    else if (user.Role === "customer") {
      unAssinTicket = await TICKET.find({
        ...unassignedQuery,
        RequesterId: id,
      })
        .populate("RequesterId", "Name Email")
        .sort({ createdAt: -1 });
    }

    // 4. Support agent sees active unassigned tickets (optionally scoped by Category if set)
    else if (user.Role === "supportAgent") {
      const agentFilter = { ...unassignedQuery };
      if (user.Category) {
        agentFilter.Category = user.Category;
      }
      unAssinTicket = await TICKET.find(agentFilter)
        .populate("RequesterId", "Name Email")
        .sort({ createdAt: -1 });
    } else {
      return next(new AppError("Invalid user role", 403));
    }

    return res.status(200).json({
      success: true,
      unassignedCount: unAssinTicket.length,
      unAssinTicket,
    });
  } catch (error) {
    return next(error);
  }
};




module.exports = {
  createTicket,
  myTicketList,
  assignTicket,
  allTicket,
  getTicketById,
  unassignedTickets,
};
