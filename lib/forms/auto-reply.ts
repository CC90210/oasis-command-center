/**
 * lib/forms/auto-reply.ts - a public form's optional "got it, here is what
 * happens next" email (2026-12-01).
 *
 * OFF unless the form's own config turns it on (forms.auto_reply, migration
 * bravo__264: { "enabled": true, "next_steps": "..." }). When it is on, the
 * form's last step sends, through the website check's pipeline
 * (lib/email/auto-reply.ts: one per lead per form, one automatic email per
 * address a day, opt-outs honoured, Cloudflare Email Sending as "OASIS AI"
 * <support@oasisai.work>, replies to CC, the outcome recorded).
 *
 * NEVER THE VISITOR'S OWN WORDS. The email is the form's name and OASIS's
 * next-steps text: nothing a visitor typed is echoed, not even their name, so
 * an OASIS email can never carry a stranger's text to whatever address they
 * entered.
 *
 * ONLY OASIS'S OWN FORMS, and only those without an email of their own: the
 * AI audit (its confirmation), the funnel (its welcome), the support desk (its
 * acknowledgement) and the website check (its report email) answer already.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isOasisInternalTenant } from "@/lib/ai/tools/client-safe-registry";
import { AI_AUDIT_SLUG, AI_AUDIT_TENANT_ID } from "@/lib/forms/oasis-ai-audit-seed";
import { OASIS_FUNNEL_SLUG, OASIS_FUNNEL_TENANT_ID } from "@/lib/forms/oasis-funnel-seed";
import { SUPPORT_FORM_SLUG, SUPPORT_FORM_TENANT_ID } from "@/lib/delivery/support-form";
import { SCAN_OFFER_SLUG } from "@/lib/site-scan/offer";
import { LEAD_EMAIL_KEYS, typedContact } from "@/lib/forms/contact-gate";
import { autoReplyKey, sendPublicAutoReply, type AutoReplyDeps, type AutoReplyResult } from "@/lib/email/auto-reply";

export const FORM_AUTO_REPLY_SOURCE = "form_auto_reply";
const NEXT_STEPS_MAX = 600;
export const DEFAULT_NEXT_STEPS = "A founder at OASIS reads every request and replies to you by email.";

export type FormAutoReplyConfig = { nextSteps: string };

/** forms.auto_reply, parsed: the config when it is turned on, else null. A malformed value is off. */
export function parseFormAutoReply(value: unknown): FormAutoReplyConfig | null {
  let v: unknown = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as { enabled?: unknown; next_steps?: unknown };
  if (o.enabled !== true) return null;
  const text = typeof o.next_steps === "string" ? o.next_steps.replace(/\s+/g, " ").trim().slice(0, NEXT_STEPS_MAX) : "";
  return { nextSteps: text || DEFAULT_NEXT_STEPS };
}

/** The forms that already answer the person with an email of their own, by EXACT workspace and slug. */
export function hasOwnTransactionalEmail(form: { tenant_id: string; slug: string }): boolean {
  return (
    (form.tenant_id === AI_AUDIT_TENANT_ID && (form.slug === AI_AUDIT_SLUG || form.slug === SCAN_OFFER_SLUG)) ||
    (form.tenant_id === OASIS_FUNNEL_TENANT_ID && form.slug === OASIS_FUNNEL_SLUG) ||
    (form.tenant_id === SUPPORT_FORM_TENANT_ID && form.slug === SUPPORT_FORM_SLUG)
  );
}

/** The email: the form's name and OASIS's own next steps, nothing the visitor typed. */
export function composeFormAutoReply(input: { formName: string; nextSteps: string }): { subject: string; body: string } {
  const name = input.formName.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "our form";
  return {
    subject: `We got your request: ${name}`,
    body: [
      "Hi there,",
      "",
      `Thanks for your request through "${name}". It reached us, and there is nothing more you need to do right now.`,
      "",
      `What happens next: ${input.nextSteps}`,
      "",
      "If you need anything before then, reply to this email.",
      "",
      "The OASIS team",
    ].join("\n"),
  };
}

/** The form's auto-reply config, read on its own so a database without the column reads as off. */
export async function formAutoReplyConfig(db: SupabaseClient, form: { id: string; tenant_id: string }): Promise<FormAutoReplyConfig | null> {
  const r = await db.from("forms").select("auto_reply").eq("tenant_id", form.tenant_id).eq("id", form.id).maybeSingle();
  if (r.error) {
    if (!/no such column|auto_reply/i.test(r.error.message)) console.error("[forms.auto-reply] config not read; treated as off", { form_id: form.id, error: r.error.message });
    return null;
  }
  return parseFormAutoReply((r.data as { auto_reply?: unknown } | null)?.auto_reply ?? null);
}

export type FormAutoReplyOutcome = AutoReplyResult | { status: "not_oasis" | "own_email" | "off" };

/**
 * The form's last step: send its auto-reply if it has one turned on. Never
 * throws; the outcome is returned and, once a send is attempted, on its row.
 */
export async function maybeSendFormAutoReply(
  input: {
    db: SupabaseClient;
    form: { id: string; tenant_id: string; slug: string; name: string | null };
    leadId: string;
    answers: Record<string, unknown>;
    /** The form's own fields: an email field the builder renamed (work_email) is still found by its type. */
    fields?: ReadonlyArray<{ name: string; type: string }>;
  },
  deps: AutoReplyDeps = {},
): Promise<FormAutoReplyOutcome> {
  const { db, form } = input;
  if (!isOasisInternalTenant(form.tenant_id)) return { status: "not_oasis" };
  if (hasOwnTransactionalEmail(form)) return { status: "own_email" };
  const config = await formAutoReplyConfig(db, form);
  if (!config) return { status: "off" };
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = input.answers[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  // By type first, as the contact gate reads it (lib/forms/contact-gate.ts typedContact), then the standard names.
  const to = typedContact(input.fields ?? [], input.answers).email || pick(...LEAD_EMAIL_KEYS, "business_email");
  const mail = composeFormAutoReply({ formName: form.name || form.slug, nextSteps: config.nextSteps });
  return sendPublicAutoReply(
    {
      db,
      tenantId: form.tenant_id,
      leadId: input.leadId,
      to,
      key: autoReplyKey("form-auto-reply:v1", form.tenant_id, form.id, input.leadId),
      source: FORM_AUTO_REPLY_SOURCE,
      subject: mail.subject,
      body: mail.body,
      metadata: { form_id: form.id, form_slug: form.slug },
      label: "forms.auto-reply",
    },
    deps,
  );
}
