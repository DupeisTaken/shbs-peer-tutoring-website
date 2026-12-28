import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { localizeClientError } from "~/lib/account-error-message";
import { api } from "~/trpc/react";
import { Button } from "../ui/button";
import { useSafeLocale } from "../use-safe-locale";

/** This deliberate staff write fills missing reviewer notices without replaying
 * decisions. Its lifetime and same-turn guard are independent of list refresh. */
export function ReviewerNotificationRefresh() {
  const t = useTranslations("approvals");
  const locale = useSafeLocale();
  const reconcile = api.notification.reconcileManagementReviews.useMutation();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{
    pending: number;
    created: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <Button
        size="compact"
        disabled={pending}
        onClick={async () => {
          if (inFlight.current) return;
          inFlight.current = true;
          setPending(true);
          setResult(null);
          setError(null);
          try {
            setResult(await reconcile.mutateAsync());
          } catch (failure) {
            setError(
              localizeClientError(
                failure instanceof Error ? failure : undefined,
                locale,
                t("reviewerNoticesFailed"),
              ),
            );
          } finally {
            inFlight.current = false;
            setPending(false);
          }
        }}
      >
        {t(pending ? "reviewerNoticesPending" : "reviewerNoticesRefresh")}
      </Button>
      {result && (
        <p role="status" className="max-w-xl text-sm text-slate-700">
          {t("reviewerNoticesResult", result)}
        </p>
      )}
      {error && (
        <p role="alert" className="max-w-xl text-sm text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
