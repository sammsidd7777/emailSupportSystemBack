
const USER = require("../module/userSchema");
const TICKET = require("../module/ticketSchema");
const TICKET_TRANSFER_HISTORY = require("../module/ticketTransferHistorySchema");
const AppError = require("../utils/AppError");
const TICKETMESSAGE = require("../module/ticketMessageSchema");
const mongoose = require("mongoose");

const sendEmail = require("../utils/email");
const { computeAgentAvailability } = require("../utils/agentAvailability");
const {
  isModelReadyOrStubbed,
  recordTicketHistoryEvent,
  emitTicketSocketUpdate,
} = require("../utils/ticketHistoryHelper");


// 1. Get tickets assigned to the logged-in agent
 const getMyAssignedTickets = async (req, res, next) => {
  try {
    const agentId = req.user?._id;

    if (!agentId) {
      return next(
        new AppError("Authentication required.", 401)
      );
    }

    const agent = await USER.findById(agentId);

    if (!agent) {
      return next(
        new AppError("Agent not found.", 404)
      );
    }

    if (agent.Role !== "supportAgent") {
      return next(
        new AppError(
          "Access denied. Only support agents can view assigned tickets.",
          403
        )
      );
    }

    // Fetch all tickets assigned to this agent
    const tickets = await TICKET.find({
      AssignedTo: agentId,
    })
      .populate("RequesterId", "Name Email")
      .populate("AssignedTo", "Name Email Role")
      .sort({ createdAt: -1 });

    // Calculate ticket counts by status
    const stats = {
      total: tickets.length,
      open: 0,
      progress: 0,
      resolved: 0,
      closed: 0,
      urgent: 0,
    };

    tickets.forEach((ticket) => {
      const status = String(ticket.Status || "open")
        .trim()
        .toLowerCase()
        .replace(/[_-]+/g, " ")
        .replace(/\s+/g, " ");

      const priority = String(ticket.Priority || "").trim().toLowerCase();

      if (status === "open") {
        stats.open++;
      } else if (
        ["progress", "in progress", "inprogress"].includes(status)
      ) {
        stats.progress++;
      } else if (status === "resolved") {
        stats.resolved++;
      } else if (status === "closed") {
        stats.closed++;
      }

      if (
        ["urgent", "high"].includes(priority) &&
        !["resolved", "closed"].includes(status)
      ) {
        stats.urgent++;
      }
    });

    return res.status(200).json({
      success: true,
      count: tickets.length,
      stats,
      tickets,
    });
  } catch (error) {
    return next(error);
  }
};

// 2. Get details of one ticket assigned to this agent



const getAgentTicketById = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const agentId = req.user?._id;

    if (!agentId) {
      return next(new AppError("Authentication required.", 401));
    }

    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }

    const agent = await USER.findById(agentId);

    if (!agent) {
      return next(new AppError("Agent not found.", 404));
    }

    const ticket = await TICKET.findById(ticketId)
      .populate("AssignedTo", "Name Email Role")
      .lean();

    if (!ticket) {
      return next(new AppError("Ticket not found.", 404));
    }

    const assignedAgentId = ticket.AssignedTo?._id || ticket.AssignedTo;
    const isCurrentOwner = Boolean(
      assignedAgentId && String(assignedAgentId) === String(agent._id)
    );

    let isInvolved = isCurrentOwner;
    if (!isInvolved) {
      const origId = ticket.OriginalAssignedTo?._id || ticket.OriginalAssignedTo;
      const escId = ticket.EscalatedBy?._id || ticket.EscalatedBy;
      if (
        (origId && String(origId) === String(agent._id)) ||
        (escId && String(escId) === String(agent._id))
      ) {
        isInvolved = true;
      } else if (isModelReadyOrStubbed(TICKET_TRANSFER_HISTORY)) {
        const involvedHistory = await TICKET_TRANSFER_HISTORY.findOne({
          ticketId: ticket._id,
          $or: [
            { fromAgentId: agent._id },
            { toAgentId: agent._id },
            { performedBy: agent._id },
          ],
        }).lean();
        if (involvedHistory) isInvolved = true;
      }
    }

    if (!isInvolved) {
      return next(
        new AppError("Ticket is not assigned to this agent.", 403)
      );
    }

    // Find the message document and its nested Messages array
    const ticketMessage = await TICKETMESSAGE.findOne({
      TicketId: ticket._id,
    }).lean();

    return res.status(200).json({
      success: true,
      message: "Ticket fetched successfully.",
      isCurrentOwner,
      ticket: {
        ...ticket,
        Messages: ticketMessage?.Messages || [],
      },
    });
  } catch (error) {
    return next(error);
  }
};


// 3. Reply to an assigned ticket
 


const replyToTicketByAgent = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const { message } = req.body;
    const agentId = req.user?._id;

    if (!agentId) {
      return next(new AppError("Authentication required.", 401));
    }

    if (typeof message !== "string" || !message.trim()) {
      return next(new AppError("Reply message is required.", 400));
    }

    const ticket = await TICKET.findOne({
      _id: ticketId,
      AssignedTo: agentId,
    });

    if (!ticket) {
      return next(
        new AppError("Ticket not found or not assigned to you.", 404)
      );
    }

    if (
      ["resolved", "closed"].includes(
        String(ticket.Status || "").toLowerCase()
      )
    ) {
      return next(
        new AppError(
          "Cannot reply to a closed or resolved ticket.",
          400
        )
      );
    }

    const conversation = await TICKETMESSAGE.findOne({
      TicketId: ticket._id,
    });

    if (!conversation) {
      return next(
        new AppError("Conversation not found for this ticket.", 404)
      );
    }

    // Save the agent's reply first
    conversation.Messages.push({
      SenderId: agentId,
      SenderEmail: req.user.Email,
      SenderRole: "supportAgent",
      Body: message.trim(),
      Source: "web",
      Type: "public",
    });

    await conversation.save();

    // Send email notification to customer
    let emailStatus = "sent";

    try {
      if (!ticket.RequesterEmail) {
        throw new Error("Customer email is missing");
      }

      const escapeHtml = (value = "") =>
        String(value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#039;");

      const frontendUrl = process.env.CLIENT_URL?.replace(/\/+$/, "");

      const ticketUrl = frontendUrl
        ? `${frontendUrl}/user/tickets/${ticket._id}`
        : "";

      const ticketNumber =
        ticket.TicketNumber || conversation.TicketNumber || ticket._id;

      await sendEmail({
        to: ticket.RequesterEmail,
        subject: `New reply on ticket ${ticketNumber}`,
        text: `
Hello ${ticket.RequesterName || "Customer"},

Your support agent has replied to your ticket.

Ticket: ${ticketNumber}
Subject: ${ticket.Subject || "Support Ticket"}

Agent's reply:
${message.trim()}

${ticketUrl ? `View your ticket: ${ticketUrl}` : ""}

Regards,
BitMax Support Team
        `.trim(),

        html: `
          <div style="margin:0;padding:25px 12px;background:#f3f4f6;font-family:Arial,sans-serif;color:#1f2937;">
            <div style="max-width:600px;margin:auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">

              <div style="background:#111827;padding:25px;text-align:center;">
                <h1 style="margin:0;color:#f5c451;">BitMax Support</h1>
                <p style="margin:8px 0 0;color:#ffffff;">New Ticket Reply</p>
              </div>

              <div style="padding:26px;">
                <h2 style="margin-top:0;">
                  Hello ${escapeHtml(ticket.RequesterName || "Customer")}!
                </h2>

                <p style="font-size:15px;line-height:1.7;color:#4b5563;">
                  Your support agent has replied to your ticket.
                </p>

                <div style="padding:15px;background:#fffbeb;border:1px solid #f3df9b;border-radius:9px;">
                  <p style="margin:5px 0;">
                    <strong>Ticket:</strong> ${escapeHtml(ticketNumber)}
                  </p>
                  <p style="margin:5px 0;">
                    <strong>Subject:</strong> ${escapeHtml(ticket.Subject || "Support Ticket")}
                  </p>
                </div>

                <h3 style="margin:25px 0 12px;">Agent's Reply</h3>

                <div style="padding:18px;background:#f9fafb;border-left:4px solid #d4a72c;border-radius:6px;">
                  <p style="margin:0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.8;color:#374151;">${escapeHtml(message.trim())}</p>
                </div>

                ${
                  ticketUrl
                    ? `
                      <div style="text-align:center;margin:28px 0;">
                        <a href="${escapeHtml(ticketUrl)}"
                           style="display:inline-block;padding:13px 24px;background:#d4a72c;color:#111827;text-decoration:none;font-weight:bold;border-radius:7px;">
                          View Ticket Conversation
                        </a>
                      </div>
                    `
                    : ""
                }

                <p style="font-size:14px;line-height:1.7;color:#6b7280;">
                  You can log in to your account to view the conversation and continue communicating with our support team.
                </p>

                <p>Regards,<br /><strong>BitMax Support Team</strong></p>
              </div>

              <div style="padding:15px;text-align:center;background:#f9fafb;border-top:1px solid #e5e7eb;">
                <p style="margin:0;font-size:12px;color:#9ca3af;">
                  Automated notification from BitMax Support.
                </p>
              </div>

            </div>
          </div>
        `,
      });

      console.log("Agent reply email sent:", ticket.RequesterEmail);
    } catch (emailError) {
      emailStatus = "failed";

      console.error(
        "Agent reply email failed:",
        emailError.message
      );
    }

    return res.status(201).json({
      success: true,
      message: "Reply added successfully.",
      data: conversation,
      emailStatus,
    });
  } catch (error) {
    return next(error);
  }
};

// 4. Update status of an assigned ticket


const escapeHtml = (value = "") =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");


const updateTicketStatus = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const { status } = req.body;
    const agentId = req.user?._id;

    if (!agentId) {
      return next(new AppError("Authentication required.", 401));
    }

    const rawStatus = String(status || "")
      .toLowerCase()
      .replace(/[-\s]+/g, "_")
      .trim();

    const statusAliases = {
      open: "open",
      progress: "in_progress",
      in_progress: "in_progress",
      inprogress: "in_progress",
      resolved: "resolved",
      closed: "closed",
    };

    const normalizedStatus = statusAliases[rawStatus];

    if (!normalizedStatus) {
      return next(
        new AppError(
          "Invalid status. Use open, in_progress, resolved, or closed.",
          400
        )
      );
    }

    const ticket = await TICKET.findOne({
      _id: ticketId,
      AssignedTo: agentId,
    });

    if (!ticket) {
      return next(
        new AppError("Ticket not found or not assigned to you.", 404)
      );
    }

    const previousStatus = String(ticket.Status || "").toLowerCase();

    // Email only on the first transition to resolved or closed
    const shouldSendEmail =
      ["resolved", "closed"].includes(normalizedStatus) &&
      !["resolved", "closed"].includes(previousStatus);

    // Save status and lifecycle timestamps
    ticket.Status = normalizedStatus;
    if (normalizedStatus === "resolved") {
      ticket.ResolvedAt = ticket.ResolvedAt || new Date();
      ticket.ClosedAt = null;
      if (ticket.EscalationStatus && ticket.EscalationStatus !== "NONE") {
        ticket.EscalationStatus = "RESOLVED";
      }
    } else if (normalizedStatus === "closed") {
      ticket.ClosedAt = new Date();
      if (ticket.EscalationStatus && ticket.EscalationStatus !== "NONE") {
        ticket.EscalationStatus = "RESOLVED";
      }
    } else {
      ticket.ResolvedAt = null;
      ticket.ClosedAt = null;
    }
    await ticket.save();

    if (previousStatus !== normalizedStatus) {
      await recordTicketHistoryEvent({
        ticketId: ticket._id,
        actionType:
          normalizedStatus === "resolved"
            ? "TICKET_RESOLVED"
            : normalizedStatus === "closed"
            ? "TICKET_CLOSED"
            : "STATUS_UPDATED",
        fromAgentId: agentId,
        toAgentId: agentId,
        fromRole: "supportAgent",
        toRole: normalizedStatus === "resolved" || normalizedStatus === "closed" ? "customer" : "supportAgent",
        performedBy: agentId,
        reason: `Status changed from ${previousStatus} to ${normalizedStatus}`,
        priorityLevel: ticket.Priority,
        previousStatus,
        newStatus: normalizedStatus,
      });
    }

    let emailStatus = "not_required";

    if (shouldSendEmail) {
      try {
        if (!ticket.RequesterEmail) {
          throw new Error("Customer email is missing");
        }

        // Fetch ticket conversation
        const ticketConversation = await TICKETMESSAGE.findOne({
          TicketId: ticket._id,
        }).lean();

        const messages = (ticketConversation?.Messages || []).filter(
          (message) => message.Type !== "internal"
        );

        const escapeHtml = (value = "") =>
          String(value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#039;");

        const chatHtml = messages.length
          ? messages
              .map((message) => {
                const sender = message.SenderRole || "Support";
                const body = message.Body || "";
                const date = message.createdAt
                  ? new Date(message.createdAt).toLocaleString("en-IN", {
                      dateStyle: "medium",
                      timeStyle: "short",
                      timeZone: "Asia/Kolkata",
                    })
                  : "";

                return `
                  <div style="padding:14px;margin:12px 0;border:1px solid #e5e7eb;border-radius:10px;background:#ffffff;">
                    <div style="font-weight:bold;color:#a07814;font-size:13px;">
                      ${escapeHtml(sender)}
                    </div>
                    <div style="margin-top:8px;color:#374151;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere;">
                      ${escapeHtml(body)}
                    </div>
                    <div style="margin-top:10px;color:#9ca3af;font-size:11px;">
                      ${escapeHtml(date)}
                    </div>
                    <div style="margin-top:5px;color:#9ca3af;font-size:11px;">
                      Source: ${escapeHtml(message.Source || "web")}
                    </div>
                  </div>
                `;
              })
              .join("")
          : `<p style="color:#6b7280;">No public messages were found for this ticket.</p>`;

        const ticketNumber = ticket.TicketNumber || ticket._id;
        const subject = ticket.Subject || "Support Ticket";
        const frontendUrl = process.env.CLIENT_URL?.replace(/\/+$/, "");
        const ticketUrl = frontendUrl
          ? `${frontendUrl}/user/tickets/${ticket._id}`
          : "";

        await sendEmail({
          to: ticket.RequesterEmail,
          subject: `Ticket ${ticketNumber} ${normalizedStatus}`,
          text: [
            `Your ticket "${subject}" has been ${normalizedStatus}.`,
            `Ticket Number: ${ticketNumber}`,
            `Chat messages included: ${messages.length}`,
            ticketUrl ? `View ticket: ${ticketUrl}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),

          html: `
            <div style="margin:0;padding:25px 12px;background:#f3f4f6;font-family:Arial,sans-serif;color:#1f2937;">
              <div style="max-width:650px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">

                <div style="background:#111827;padding:25px;text-align:center;">
                  <h1 style="margin:0;color:#f5c451;">BitMax Support</h1>
                  <p style="margin:8px 0 0;color:#ffffff;">Ticket Status Update</p>
                </div>

                <div style="padding:25px;">
                  <h2>Your ticket has been ${escapeHtml(normalizedStatus)}</h2>

                  <p><strong>Ticket:</strong> ${escapeHtml(ticketNumber)}</p>
                  <p><strong>Subject:</strong> ${escapeHtml(subject)}</p>
                  <p><strong>Status:</strong> ${escapeHtml(normalizedStatus.toUpperCase())}</p>

                  <hr style="border:0;border-top:1px solid #e5e7eb;margin:24px 0;" />

                  <h3>Conversation History</h3>
                  <p style="color:#6b7280;font-size:13px;">
                    ${messages.length} public message(s), oldest to newest.
                  </p>

                  ${chatHtml}

                  ${
                    ticketUrl
                      ? `
                        <div style="text-align:center;margin:28px 0;">
                          <a href="${escapeHtml(ticketUrl)}"
                             style="display:inline-block;padding:13px 22px;background:#d4a72c;color:#111827;text-decoration:none;font-weight:bold;border-radius:7px;">
                            View Ticket
                          </a>
                        </div>
                      `
                      : ""
                  }

                  <p style="color:#6b7280;line-height:1.7;">
                    Thank you for contacting BitMax Support. Please keep this
                    email for your records.
                  </p>

                  <p>Regards,<br /><strong>BitMax Support Team</strong></p>
                </div>

                <div style="padding:15px;text-align:center;background:#f9fafb;border-top:1px solid #e5e7eb;">
                  <p style="margin:0;font-size:12px;color:#9ca3af;">
                    Automated notification from BitMax Support.
                  </p>
                </div>
              </div>
            </div>
          `,
        });

        emailStatus = "sent";
        console.log("Ticket history email sent:", ticket.RequesterEmail);
      } catch (emailError) {
        emailStatus = "failed";
        console.error("Ticket history email failed:", emailError.message);
      }
    }

    return res.status(200).json({
      success: true,
      message: "Ticket status updated successfully.",
      ticket,
      emailStatus,
    });
  } catch (error) {
    return next(error);
  }
};



// 5. Get logged-in agent profile
 const getAgentProfile = async (req, res, next) => {
  try {
    const agentId = req.user?._id;

    if (!agentId) {
      return next(new AppError("Authentication required.", 401));
    }

    const agent = await USER.findById(agentId).select(
      "-PasswordHash -OtpHash -EmailOtpHash -RefreshToken"
    );

    if (!agent) {
      return next(new AppError("Agent not found.", 404));
    }

    return res.status(200).json({
      success: true,
      agent,
    });
  } catch (error) {
    return next(error);
  }
};

// 6. Get unassigned tickets available to support agents
const getAgentUnassignedTickets = async (req, res, next) => {
  try {
    const agentId = req.user?._id;
    if (!agentId) {
      return next(new AppError("Authentication required.", 401));
    }

    const agent = await USER.findById(agentId);
    if (!agent || agent.Role !== "supportAgent") {
      return next(
        new AppError("Access denied. Support agent role required.", 403)
      );
    }

    const query = {
      $or: [{ AssignedTo: { $exists: false } }, { AssignedTo: null }],
      Status: { $nin: ["resolved", "closed"] },
    };

    const tickets = await TICKET.find(query)
      .populate("RequesterId", "Name Email")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      count: tickets.length,
      tickets,
    });
  } catch (error) {
    return next(error);
  }
};

// 7. Claim an unassigned ticket for the logged-in support agent
const claimTicketByAgent = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const agentId = req.user?._id;

    if (!agentId) {
      return next(new AppError("Authentication required.", 401));
    }

    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }

    const agent = await USER.findById(agentId);
    if (!agent || agent.Role !== "supportAgent") {
      return next(
        new AppError("Access denied. Support agent role required.", 403)
      );
    }

    const availability = await computeAgentAvailability(agentId);
    if (!availability.eligibleForTickets) {
      return next(
        new AppError(
          availability.reason ||
            `You are currently ${availability.state} and cannot claim new tickets.`,
          409
        )
      );
    }

    const claimedTicket = await TICKET.findOneAndUpdate(
      {
        _id: ticketId,
        $or: [{ AssignedTo: { $exists: false } }, { AssignedTo: null }],
        Status: { $nin: ["resolved", "closed"] },
      },
      {
        $set: {
          AssignedTo: agent._id,
          OriginalAssignedTo: agent._id,
          Assigned: true,
          Status: "in_progress",
        },
      },
      { new: true }
    ).populate("AssignedTo", "Name Email Role AgentRole");

    if (!claimedTicket) {
      return next(
        new AppError(
          "Ticket is unavailable or already assigned to another agent.",
          409
        )
      );
    }

    await recordTicketHistoryEvent({
      ticketId: claimedTicket._id,
      actionType: "AGENT_CLAIMED",
      fromAgentId: null,
      toAgentId: agent._id,
      fromRole: "system",
      toRole: "supportAgent",
      performedBy: agent._id,
      reason: "Agent self-claimed unassigned ticket",
      priorityLevel: claimedTicket.Priority,
      previousStatus: "open",
      newStatus: "in_progress",
    });

    emitTicketSocketUpdate(req.app?.get("io"), {
      event: "ticket:ownership-changed",
      userIds: [agent._id],
      broadcastToAll: true,
      payload: { ticketId: String(claimedTicket._id), newOwnerId: String(agent._id) },
    });

    return res.status(200).json({
      success: true,
      message: "Ticket assigned to you successfully.",
      ticket: claimedTicket,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getMyAssignedTickets,
  getAgentTicketById,
  replyToTicketByAgent,
  updateTicketStatus,
  getAgentProfile,
  getAgentUnassignedTickets,
  claimTicketByAgent,
};