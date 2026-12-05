// NOT LIVE: this file is not a route yet (a route must be app/api/<name>/route.ts).
// Security rules for when it is wired up:
// - It reads data with the caller's own sign-in, so the database only returns
//   the caller's store. Never switch it to the service-role key.
// - Only owners and managers may send notifications.
import { NextRequest, NextResponse } from "next/server";

type Employee = {
  id: string;
  employee_name: string;
  email: string | null;
  phone: string | null;
  notify_email: boolean | null;
  notify_sms: boolean | null;
  status: string | null;
};

function requiredEnvironment(name: string) {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Missing server environment variable: ${name}`);
  }

  return value;
}

async function verifyManager(request: NextRequest) {
  const authorization = request.headers.get("authorization");

  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }

  const supabaseUrl = requiredEnvironment("NEXT_PUBLIC_SUPABASE_URL");
  const anonKey = requiredEnvironment("NEXT_PUBLIC_SUPABASE_ANON_KEY");

  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: anonKey,
      Authorization: authorization,
    },
    cache: "no-store",
  });

  if (!response.ok) return null;
  const user = (await response.json()) as { id?: string };
  if (!user.id) return null;

  // Only owners and managers of a store may notify its team.
  const profiles = await supabaseRest<Array<{ role: string | null }>>(
    authorization,
    `profiles?select=role&id=eq.${encodeURIComponent(user.id)}&limit=1`,
  );
  const role = profiles[0]?.role;
  if (role !== "owner" && role !== "manager") return null;

  return authorization;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

// Reads with the caller's own sign-in so row-level security limits every
// result to the caller's store.
async function supabaseRest<T>(authorization: string, path: string): Promise<T> {
  const supabaseUrl = requiredEnvironment("NEXT_PUBLIC_SUPABASE_URL");
  const anonKey = requiredEnvironment("NEXT_PUBLIC_SUPABASE_ANON_KEY");

  const response = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    headers: {
      apikey: anonKey,
      Authorization: authorization,
    },
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error(
      `Supabase request failed: ${response.status} ${await response.text()}`,
    );
  }

  return (await response.json()) as T;
}

async function sendEmail(to: string, subject: string, html: string) {
  const apiKey = requiredEnvironment("RESEND_API_KEY");
  const from = requiredEnvironment("RESEND_FROM_EMAIL");

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html,
    }),
  });

  if (!response.ok) {
    throw new Error(`Email failed for ${to}: ${await response.text()}`);
  }
}

async function sendSms(to: string, body: string) {
  const accountSid = requiredEnvironment("TWILIO_ACCOUNT_SID");
  const authToken = requiredEnvironment("TWILIO_AUTH_TOKEN");
  const fromNumber = requiredEnvironment("TWILIO_PHONE_NUMBER");

  const form = new URLSearchParams({
    To: to,
    From: fromNumber,
    Body: body,
  });

  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(
          `${accountSid}:${authToken}`,
        ).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    },
  );

  if (!response.ok) {
    throw new Error(`SMS failed for ${to}: ${await response.text()}`);
  }
}

export async function POST(request: NextRequest) {
  try {
    const authorization = await verifyManager(request);
    if (!authorization) {
      return NextResponse.json(
        { success: false, message: "Manager authentication required." },
        { status: 401 },
      );
    }

    const body = (await request.json()) as { weekStart?: string };
    const weekStart = body.weekStart;

    if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
      return NextResponse.json(
        { success: false, message: "A valid weekStart date is required." },
        { status: 400 },
      );
    }

    const encodedWeek = encodeURIComponent(weekStart);
    const schedules = await supabaseRest<Array<{ id: string }>>(
      authorization,
      `schedules?select=id&week_start=eq.${encodedWeek}&status=eq.Published&limit=1`,
    );

    if (schedules.length === 0) {
      return NextResponse.json(
        {
          success: false,
          message: "Publish the schedule before sending notifications.",
        },
        { status: 400 },
      );
    }

    const employees = await supabaseRest<Employee[]>(
      authorization,
      "employees?select=id,employee_name,email,phone,notify_email,notify_sms,status&or=(status.eq.Active,status.is.null)&order=employee_name.asc",
    );

    const origin =
      process.env.NEXT_PUBLIC_SITE_URL ||
      new URL(request.url).origin;

    const teamLink = `${origin}/team-schedule?week=${weekStart}`;
    const subject = `Work schedule published for week of ${weekStart}`;
    const smsBody = `Your work schedule for the week of ${weekStart} is published: ${teamLink}`;

    let emailSent = 0;
    let smsSent = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const employee of employees) {
      let sentForEmployee = false;

      if (employee.notify_email !== false && employee.email) {
        try {
          await sendEmail(
            employee.email,
            subject,
            `
              <div style="font-family:Arial,sans-serif;line-height:1.5">
                <h2>Your work schedule is ready</h2>
                <p>Hello ${escapeHtml(employee.employee_name)},</p>
                <p>The schedule for the week of <strong>${weekStart}</strong> has been published.</p>
                <p>
                  <a href="${teamLink}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:6px">
                    View Team Schedule
                  </a>
                </p>
                <p>Direct link: ${teamLink}</p>
              </div>
            `,
          );
          emailSent += 1;
          sentForEmployee = true;
        } catch (error) {
          errors.push(
            error instanceof Error ? error.message : String(error),
          );
        }
      }

      if (employee.notify_sms !== false && employee.phone) {
        try {
          await sendSms(employee.phone, smsBody);
          smsSent += 1;
          sentForEmployee = true;
        } catch (error) {
          errors.push(
            error instanceof Error ? error.message : String(error),
          );
        }
      }

      if (!sentForEmployee) {
        skipped += 1;
      }
    }

    return NextResponse.json({
      success: errors.length === 0,
      message:
        errors.length === 0
          ? "Notifications sent successfully."
          : "Some notifications could not be sent.",
      emailSent,
      smsSent,
      skipped,
      errors,
    }, { status: errors.length === 0 ? 200 : 207 });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Unexpected notification error.",
      },
      { status: 500 },
    );
  }
}
