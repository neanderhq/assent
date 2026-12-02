import { z } from "zod";
import { AppError } from "./errors";

export const identifier = z.uuid();
const label = (max: number) => z.string().trim().min(1).max(max).refine((s) => !/[\x00-\x1f\x7f]/.test(s), "Remove control characters.");
const longer = z.string().trim().min(1).max(1600).refine((s) => !/[\x00-\x08\x0b-\x1f\x7f]/.test(s), "Remove control characters.");
export const emailAddress = z.email().max(254).transform((value) => value.toLowerCase());
export const roles = ["employee", "manager", "finance", "admin"] as const;
export const categories = ["Software", "Hardware", "Professional services", "Marketing", "Operations", "Other"] as const;
export const currencies = ["USD", "EUR", "GBP", "CAD", "AUD", "INR", "JPY", "AED", "SGD", "CHF"] as const;
export const workspaceInput = z.object({name: label(100), displayName: label(80)});
export const inviteInput = z.object({email: emailAddress, role: z.enum(roles)});
export const requestInput = z.object({
  title: label(110), vendor: label(140), amount: label(16), currency: z.enum(currencies),
  department: label(80), category: z.enum(categories), reason: longer,
});
export const decisionInput = z.object({
  revision: z.number().int().positive(), outcome: z.enum(["approved","rejected"]),
  reason: z.string().trim().max(1600).refine((s) => !/[\x00-\x08\x0b-\x1f\x7f]/.test(s)).optional(),
}).superRefine((value, ctx) => {
  if (value.outcome === "rejected" && !value.reason) {
    ctx.addIssue({ code: "custom", path: ["reason"], message: "Give a reason for rejecting this request." });
  }
});
export const policyInput = z.object({
  poAuthority: z.enum(["assent","external"]),
  financeReviewer: identifier.nullable(),
  financeCategories: z.array(z.enum(categories)).max(categories.length),
  financeThresholds: z.array(z.object({currency: z.enum(currencies), amount: label(16)})).max(currencies.length),
  departmentReviewers: z.array(z.object({department: label(80), reviewer: identifier})).max(50),
});
export type RequestInput = z.infer<typeof requestInput>;

export function moneyMinor(value: string, currency: string): number {
  const exponent = currency === "JPY" ? 0 : 2;
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(value)) throw new AppError(422, "Enter a positive amount using digits and a decimal point.");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > exponent) throw new AppError(422, currency + " permits " + exponent + " decimal places.");
  const minor = Number(whole) * 10 ** exponent + Number(fraction.padEnd(exponent, "0"));
  if (!minor) throw new AppError(422, "The amount must be greater than zero.");
  return minor;
}

export function amountText(minor: number | string, currency: string) {
  const exponent = currency === "JPY" ? 0 : 2;
  return (Number(minor) / 10 ** exponent).toFixed(exponent);
}
