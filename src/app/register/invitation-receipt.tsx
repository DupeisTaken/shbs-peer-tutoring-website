"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { CodeDisplay } from "~/app/_components/ui/code-field";
import { Modal } from "~/app/_components/ui/modal";
import { Button } from "~/app/_components/ui/button";
import { SignupError } from "~/app/_components/signup-error";
import { rememberInvitation } from "./actions";
import { SignupProgress } from "../signup/signup-progress";

export type InvitationReceiptData = {
  invitationId: string;
  code?: string;
  proof?: string;
  email?: string;
};

function useOptionalRouter(): ReturnType<typeof useRouter> | null {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

/** Mailbox verification issues a receipt here; account review still follows. The primary path
 * continues directly in this browser, while the backup invitation code opens in a dedicated modal
 * on demand (or automatically if the browser handoff fails). */
export function InvitationReceipt({
  invitation,
  tuteeSignup = false,
}: {
  invitation: InvitationReceiptData;
  tuteeSignup?: boolean;
}) {
  const t = useTranslations("accountInvitation");
  const survey = useTranslations("survey");
  const router = useOptionalRouter();
  const routerRef = useRef(router);
  const title = tuteeSignup ? survey("reviewTitle") : t("receiptTitle");
  const help = tuteeSignup ? survey("reviewHelp") : t("receiptHelp");
  const continueLabel = tuteeSignup
    ? survey("stepReview")
    : t("continueSignup");
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const reopen = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(!invitation.proof);
  const [copied, setCopied] = useState(false);
  const [handoffFailed, setHandoffFailed] = useState(false);
  const sending = useRef(false);
  const send = api.accountInvitation.email.useMutation({
    onSettled: () => {
      sending.current = false;
    },
  });
  const pendingRef = useRef(send.isPending);
  useLayoutEffect(() => {
    routerRef.current = router;
    pendingRef.current = send.isPending;
  }, [router, send.isPending]);
  // Never place proof tokens in URLs; proof travels strictly in the HttpOnly cookie
  // bound to /register-account. The optional code parameter supports manual fallback.
  const href = `/register-account?invitation=${encodeURIComponent(invitation.invitationId)}${invitation.code ? `&code=${encodeURIComponent(invitation.code)}` : ""}`;
  useEffect(() => {
    let active = true;
    if (!invitation.proof) return;
    void rememberInvitation({
      invitationId: invitation.invitationId,
      proof: invitation.proof,
    })
      .then(() => {
        if (
          active &&
          !openRef.current &&
          !sending.current &&
          !pendingRef.current &&
          routerRef.current
        ) {
          routerRef.current.replace(href);
        }
      })
      .catch(() => {
        if (active) {
          setHandoffFailed(true);
          openRef.current = true;
          setOpen(true);
        }
      })
      .finally(() => {
        if (active) setReady(true);
      });
    return () => {
      active = false;
    };
  }, [invitation.invitationId, invitation.proof, href]);
  const openReceipt = () => {
    openRef.current = true;
    setOpen(true);
  };
  const closeReceipt = () => {
    openRef.current = false;
    setOpen(false);
    requestAnimationFrame(() => reopen.current?.focus());
  };
  const handoffNotice = handoffFailed ? (
    <p
      role="status"
      className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-left text-xs text-amber-900"
    >
      {t("handoffRecovery")}
    </p>
  ) : null;

  return (
    <section className="text-center">
      {tuteeSignup ? (
        <div className="mb-4 text-left">
          <SignupProgress current={2} title={title} />
        </div>
      ) : (
        <>
          <div className="mx-auto mb-3 inline-flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 bg-green-50 text-green-700">
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              fill="none"
              className="h-5 w-5"
            >
              <path
                d="M3.5 8.5 6.5 11.5 12.5 4.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h2 className="section-title">{title}</h2>
        </>
      )}
      {invitation.email && (
        <div className="mt-2.5 flex justify-center">
          <p className="inline-flex max-w-full items-center rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-700">
            <span className="truncate">{invitation.email}</span>
          </p>
        </div>
      )}
      <p className="muted mx-auto mt-3 max-w-[36ch] text-sm">{help}</p>
      {!open && handoffNotice && <div className="mt-4">{handoffNotice}</div>}
      <div className="mt-6">
        {ready && !send.isPending ? (
          <Link
            className="btn-primary control-standard w-full text-center"
            href={href}
          >
            {continueLabel}
          </Link>
        ) : (
          <Button variant="primary" disabled className="w-full">
            {continueLabel}
          </Button>
        )}
      </div>
      <div className="mt-5 border-t border-slate-100 pt-3">
        <button
          ref={reopen}
          type="button"
          className="group text-accent-700 hover:text-accent-800 focus-visible:ring-accent-500 inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-10"
          onClick={openReceipt}
        >
          <span>{t("backupCodeHelp")}</span>
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            className="h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5"
          >
            <path
              d="M6 3.5 10.5 8 6 12.5"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>
      {open && (
        <Modal
          title={t("pageTitle")}
          description={t("backupCodeModalHelp")}
          onClose={closeReceipt}
          busy={send.isPending || !ready}
          footer={
            <Button variant="secondary" onClick={closeReceipt}>
              {t("close")}
            </Button>
          }
        >
          <div className="space-y-4">
            {handoffNotice}
            <div
              data-code-purpose="invitation"
              className="code-surface code-border rounded-xl border px-4 py-6 text-center"
            >
              <CodeDisplay code={invitation.code ?? ""} />
              {invitation.email && (
                <p className="code-label mt-3 text-sm break-all">
                  {invitation.email}
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Button
                variant="secondary"
                className="w-full"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(invitation.code ?? "")
                    .then(
                      () => setCopied(true),
                      () => setCopied(false),
                    );
                }}
              >
                {t(copied ? "copied" : "copyCode")}
              </Button>
              <Button
                variant="secondary"
                className="w-full"
                disabled={!invitation.proof || send.isPending || send.isSuccess}
                onClick={() => {
                  if (
                    invitation.proof &&
                    !sending.current &&
                    !send.isPending &&
                    !send.isSuccess
                  ) {
                    sending.current = true;
                    send.mutate({
                      invitationId: invitation.invitationId,
                      proof: invitation.proof,
                    });
                  }
                }}
              >
                {t(send.isSuccess ? "emailed" : "emailCode")}
              </Button>
            </div>
            {copied && (
              <p role="status" className="sr-only">
                {t("copied")}
              </p>
            )}
            {send.isSuccess && (
              <p role="status" className="text-center text-sm text-slate-600">
                {t("emailSent")}
              </p>
            )}
            {send.error && (
              <p role="alert" className="text-center text-sm text-red-700">
                <SignupError error={send.error} />
              </p>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}
