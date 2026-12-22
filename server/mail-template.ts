export type MailKind = "invite" | "review" | "verify" | "reset";
export type MailContent = {subject: string; text: string; html: string};

const escapeHTML = (value: string) => value.replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]!);

export function renderMail(kind: MailKind, actionUrl: string, workspaceName?: string): MailContent {
  const subject = {
    invite: "You’re invited to " + (workspaceName ?? "Neander Purchase Approvals"),
    review: "A purchase request needs your review",
    verify: "Verify your Neander Purchase Approvals email address",
    reset: "Reset your Neander Purchase Approvals password",
  }[kind];
  const body = {
    invite: "You’ve been invited to join " + (workspaceName ?? "a Neander Purchase Approvals workspace") + ". Use this email address to sign in or create an account. The invitation expires in 7 days.",
    review: "A purchase request is assigned to you. Open Neander Purchase Approvals to review the current request and record your decision.",
    verify: "Use this one-time link to confirm your email address and choose your Neander Purchase Approvals password. If you did not request an account, you can ignore this email.",
    reset: "Use this one-time link to choose a new password. If you did not request a reset, you can ignore this email.",
  }[kind];
  const button = {
    invite: "Join workspace", review: "Review request", verify: "Verify email", reset: "Reset password",
  }[kind];
  const footer = kind === "reset" || kind === "verify"
    ? "Neander Purchase Approvals sent this account email in response to a request for this address."
    : "Neander Purchase Approvals sent this email because your address is associated with this workspace action.";
  const [s, b, u, c, f] = [subject, body, actionUrl, button, footer].map(escapeHTML);
  return {
    subject,
    text: ["Neander Purchase Approvals", subject, body, button + "\n" + actionUrl, footer].join("\n\n"),
    html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + s
      + '</title></head><body style="margin:0;background:#f4f5f7;color:#171b2a;font-family:Arial,sans-serif">'
      + '<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden" aria-hidden="true">' + b + '</div>'
      + '<table role="presentation" style="width:100%;border-collapse:collapse"><tr><td style="padding:16px">'
      + '<table role="presentation" style="border-collapse:separate;width:100%;max-width:608px;margin:0 auto;background:white;border:1px solid #d9dce3;border-radius:12px"><tr><td style="padding:24px">'
      + '<p style="font-size:18px;line-height:26px;font-weight:bold;color:#263274;margin:0 0 24px">Neander Purchase Approvals</p>'
      + '<h1 style="font-size:24px;line-height:32px;margin:0 0 12px;overflow-wrap:anywhere">' + s + '</h1>'
      + '<p style="font-size:16px;line-height:24px;margin:0 0 24px;overflow-wrap:anywhere">' + b + '</p>'
      + '<a style="display:inline-block;background:#263274;color:#fff;padding:14px 18px;min-height:20px;border-radius:7px;font-weight:bold;line-height:20px;text-decoration:none" href="' + u + '">' + c + '</a>'
      + '<p style="font-size:13px;line-height:20px;color:#48516a;border-top:1px solid #d9dce3;padding-top:16px;margin:28px 0 0">' + f + '</p>'
      + '</td></tr></table></td></tr></table></body></html>',
  };
}
