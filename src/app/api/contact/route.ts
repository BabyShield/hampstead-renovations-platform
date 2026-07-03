import nodemailer from "nodemailer";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

type ContactData = Record<string, string>;

const HONEYPOT_FIELDS = ["company", "companyWebsite", "website", "homepage", "url", "fax"];
const SPAM_DOMAIN_DENYLIST = new Set(["web-library.net"]);
const KNOWN_SPAM_PATTERNS = [
    /(?:^|[\s/:.])graph\.org(?:[/?#\s]|$)/i,
    /(?:^|[\s/:.])web-library\.net(?:[/?#\s]|$)/i,
    /\bBALANCE-/i,
    /\bTRANSACTION-/i,
    /\bTransfer of funds?\b/i,
    /\bTransfer to you\b/i,
    /\bRECEIVE\s*>{2,}/i,
    /\bfunds?\s+to\s+your\s+name\b/i,
];
const URL_PATTERN = /(?:https?:\/\/|www\.|(?:[a-z0-9-]+\.)+(?:org|net|com|ru|xyz|top|info|click|site|online)\b)/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UK_POSTCODE_PATTERN = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
const UK_PHONE_PATTERN = /^(\+44|0)[0-9]{9,10}$/;

export async function POST(request: Request) {
    let data: ContactData;

    try {
        data = await parseContactSubmission(request);
    } catch {
        return NextResponse.json({ success: false, error: "Invalid contact form payload" }, { status: 400 });
    }

    const spamRejectionReason = getSpamRejectionReason(data);
    if (spamRejectionReason) {
        console.warn("Blocked contact form spam submission", {
            reason: spamRejectionReason,
            source: data.source || "unknown",
        });
        return acceptedResponse();
    }

    const validationError = validateContactSubmission(data);
    if (validationError) {
        return NextResponse.json({ success: false, error: validationError }, { status: 400 });
    }

    try {
        await sendContactEmail(data);
        return acceptedResponse();
    } catch (error) {
        console.error("Contact form delivery failed", error);
        return NextResponse.json(
            {
                success: false,
                error: "We could not send your message right now. Please call 020 8054 8756 or email contact@hampsteadrenovations.co.uk.",
            },
            { status: 503 }
        );
    }
}

async function parseContactSubmission(request: Request): Promise<ContactData> {
    const contentType = request.headers.get("content-type") || "";

    if (contentType.includes("application/json")) {
        return normalizeContactData((await request.json()) as Record<string, unknown>);
    }

    const formData = await request.formData();
    const parsed: Record<string, unknown> = {};

    for (const [key, value] of formData.entries()) {
        if (typeof value === "string") {
            parsed[key] = value;
        }
    }

    return normalizeContactData(parsed);
}

function normalizeContactData(rawData: Record<string, unknown>): ContactData {
    const data: ContactData = {};

    for (const [key, value] of Object.entries(rawData || {})) {
        data[key] = typeof value === "string" ? value.trim() : "";
    }

    const firstName = data.first_name || data.firstName || "";
    const lastName = data.last_name || data.lastName || "";

    data.name = data.name || data.fullName || data.full_name || [firstName, lastName].filter(Boolean).join(" ");
    data.email = data.email || "";
    data.phone = data.phone || data.telephone || "";
    data.postcode = data.postcode || data.postCode || data.zip || "";
    data.message = data.message || data.details || data.enquiry || "";
    data.service = data.service || data.project || data.projectType || data.room_type || data.roomType || "";
    data.source = data.source || data.page || "";
    data.subject = data.subject || "";
    data.from_name = data.from_name || "";

    return data;
}

function getSpamRejectionReason(data: ContactData): string | null {
    for (const fieldName of HONEYPOT_FIELDS) {
        if (data[fieldName]) {
            return "honeypot";
        }
    }

    const searchableContent = [
        data.name,
        data.email,
        data.phone,
        data.postcode,
        data.message,
        data.service,
        data.subject,
        data.from_name,
    ].join("\n");

    if (KNOWN_SPAM_PATTERNS.some((pattern) => pattern.test(searchableContent))) {
        return "known-spam-payload";
    }

    const emailDomain = getEmailDomain(data.email);
    if (emailDomain && SPAM_DOMAIN_DENYLIST.has(emailDomain)) {
        return "blocked-email-domain";
    }

    const urlSensitiveFields = [data.name, data.phone, data.postcode, data.message, data.service];
    if (urlSensitiveFields.some((value) => value && URL_PATTERN.test(value))) {
        return "url-in-user-fields";
    }

    return null;
}

function validateContactSubmission(data: ContactData): string | null {
    if (!data.name) {
        return "Please include your name.";
    }

    if (!data.email) {
        return "Please include your email address.";
    }

    if (!EMAIL_PATTERN.test(data.email)) {
        return "Please enter a valid email address.";
    }

    if (data.phone && !UK_PHONE_PATTERN.test(data.phone.replace(/[\s()-]/g, ""))) {
        return "Please enter a valid UK phone number.";
    }

    if (data.postcode && !UK_POSTCODE_PATTERN.test(data.postcode)) {
        return "Please enter a valid UK postcode.";
    }

    return null;
}

async function sendContactEmail(data: ContactData): Promise<void> {
    const smtpHost = process.env.SMTP_HOST;
    const smtpUser = process.env.SMTP_USER;
    const smtpPass = process.env.SMTP_PASS;

    if (!smtpHost || !smtpUser || !smtpPass) {
        throw new Error("SMTP delivery is not configured");
    }

    const smtpPort = Number(process.env.SMTP_PORT || "587");
    const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: process.env.SMTP_SECURE === "true" || smtpPort === 465,
        auth: {
            user: smtpUser,
            pass: smtpPass,
        },
    });

    const recipientEmail = process.env.CONTACT_EMAIL || "contact@hampsteadrenovations.co.uk";
    const fromEmail = process.env.SMTP_FROM_EMAIL || "Hampstead Renovations <contact@hampsteadrenovations.co.uk>";

    await transporter.sendMail({
        from: fromEmail,
        to: recipientEmail,
        replyTo: data.email,
        subject: buildEmailSubject(data),
        html: buildEmailHtml(data),
        text: buildEmailText(data),
    });
}

function buildEmailSubject(data: ContactData): string {
    const service = data.service || data.projectType || "Contact Enquiry";
    return `New Enquiry - ${service}`;
}

function buildEmailHtml(data: ContactData): string {
    return `
        <h2>New Contact Form Submission</h2>
        <table style="border-collapse: collapse; width: 100%;">
            ${tableRow("Name", data.name)}
            ${tableRow("Email", data.email)}
            ${tableRow("Phone", data.phone || "Not provided")}
            ${tableRow("Postcode", data.postcode || "Not provided")}
            ${tableRow("Service", data.service || "Not provided")}
            ${tableRow("Message", data.message || "No message provided")}
            ${tableRow("Source", data.source || "Unknown source")}
        </table>
    `;
}

function buildEmailText(data: ContactData): string {
    return [
        "New Contact Form Submission",
        "",
        `Name: ${data.name}`,
        `Email: ${data.email}`,
        `Phone: ${data.phone || "Not provided"}`,
        `Postcode: ${data.postcode || "Not provided"}`,
        `Service: ${data.service || "Not provided"}`,
        `Message: ${data.message || "No message provided"}`,
        `Source: ${data.source || "Unknown source"}`,
    ].join("\n");
}

function tableRow(label: string, value: string): string {
    return `<tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>${escapeHtml(label)}</strong></td><td style="padding: 8px; border: 1px solid #ddd;">${escapeHtml(value)}</td></tr>`;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function getEmailDomain(email: string): string {
    const parts = email.toLowerCase().split("@");
    return parts.length === 2 ? parts[1] : "";
}

function acceptedResponse(message = "Thanks. Your message has been sent and our team will be in touch shortly.") {
    return NextResponse.json({ success: true, message });
}
