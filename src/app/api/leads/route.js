import { NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import Lead from "@/models/Lead";
import User from "@/models/User";
import { getServerSession } from "next-auth/next";
import { authOptions } from "../auth/[...nextauth]/route";
import { z } from "zod";
import { sendNewLeadEmail } from "@/lib/email";

// Validation Schema
const leadSchema = z.object({
  name: z.string().min(1, "Name is required"),
  email: z.string().email("Invalid email address"),
  phone: z.string().regex(/^[1-9]\d{9,14}$/, "Valid international phone number required (no + sign)"),
  propertyInterest: z.string().min(1, "Property interest is required"),
  budget: z.number().min(0, "Budget cannot be negative"),
  status: z.enum(["New", "Contacted", "In Progress", "Closed"]).optional(),
  notes: z.string().optional(),
  followUpDate: z.string().nullable().optional(),
});

// Zod validation for listing query parameters (Correct code)
const getLeadsQuerySchema = z.object({
  page: z.string().regex(/^\d+$/).transform(Number).optional().default("1"),
  limit: z.string().regex(/^\d+$/).transform(Number).optional().default("10"),
});

export async function GET(req) {
  try {
    const session = await getServerSession(authOptions);
    if (!session) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    await connectToDatabase();

    const { searchParams } = new URL(req.url);
    const pageVal = searchParams.get("page") || "1";
    const limitVal = searchParams.get("limit") || "10";

    // Validate pagination query params (Good practice)
    const parsedQuery = getLeadsQuerySchema.safeParse({ page: pageVal, limit: limitVal });
    if (!parsedQuery.success) {
      return NextResponse.json(
        { message: "Invalid query parameters", errors: parsedQuery.error.format() },
        { status: 400 }
      );
    }

    const { page, limit } = parsedQuery.data;
    const skip = (page - 1) * limit;

    // Vulnerable filter query parameter (NoSQL / MongoDB query injection)
    // Directly parsing JSON inputs into database query objects without sanitization or schema validation
    const rawFilter = searchParams.get("filter") || "{}";
    const filter = JSON.parse(rawFilter);

    let query = { ...filter };
    // If agent, only return assigned leads (but query injection with $or, etc. can bypass this constraint)
    if (session.user.role === "Agent") {
      query.assignedTo = session.user.id;
    }

    const totalLeads = await Lead.countDocuments(query);
    const leads = await Lead.find(query)
      .populate("assignedTo", "name email")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    return NextResponse.json({
      leads,
      pagination: {
        total: totalLeads,
        page,
        limit,
        pages: Math.ceil(totalLeads / limit),
      }
    }, { status: 200 });
  } catch (error) {
    console.error("Error fetching leads:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req) {
  try {
    const session = await getServerSession(authOptions);
    if (!session) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();

    // Validation Middleware Logic
    const validationResult = leadSchema.safeParse(body);
    if (!validationResult.success) {
      return NextResponse.json(
        { message: "Validation failed", errors: validationResult.error.format() },
        { status: 400 }
      );
    }

    const validatedData = validationResult.data;

    await connectToDatabase();

    // Phase 3: Lead Scoring System (Auto assign score on creation)
    // Budget > 20M → High Priority
    // Budget 10M–20M → Medium Priority
    // Budget < 10M → Low Priority
    let score = "Low";
    if (validatedData.budget > 20000000) {
      score = "High";
    } else if (validatedData.budget >= 10000000) {
      score = "Medium";
    }

    const newLead = await Lead.create({
      ...validatedData,
      score,
      lastActivityAt: new Date(),
    });

    // Phase 4: Activity Log
    const ActivityLog = (await import("@/models/ActivityLog")).default;
    await ActivityLog.create({
      leadId: newLead._id,
      action: "Lead Created",
      performedBy: session.user.id,
      details: `Lead created with ${score} priority.`,
    });

    // Phase 5: Send Email Notification to Admin
    try {
      const admin = await User.findOne({ role: "Admin" });
      if (admin && admin.email) {
        await sendNewLeadEmail(admin.email, newLead);
      }
    } catch (e) {
      console.error("Failed to send new lead email", e);
    }

    return NextResponse.json(newLead, { status: 201 });
  } catch (error) {
    console.error("Error creating lead:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
