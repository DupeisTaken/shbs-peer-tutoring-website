"use client";

import { useState } from "react";
import { Button } from "~/app/_components/ui/button";
import { Modal } from "~/app/_components/ui/modal";
import { StatusToast } from "~/app/_components/ui/top-toast";

const copy = {
  en: {
    title: "Top-Layer Save & Error Popups",
    help: "Transient save and error popups slide in from the top above headers and modal dialogs, then fade out automatically when done (pausing on hover or focus). Notices with interactive actions stay visible until dismissed.",
    triggerSaved: "Show saved popup",
    triggerError: "Show error popup",
    triggerQueued: "Show queued approval",
    openModal: "Test above modal dialog",
    clearAll: "Clear popups",
    savedText: "Changes saved.",
    errorTitle: "Could not save changes",
    errorBody:
      "This record changed while you were editing. Reload to see the latest version before saving again.",
    queuedTitle: "Sent for Head approval",
    queuedBody:
      "Your change is queued for Head review. Existing values stay unchanged until approved.",
    viewRequest: "View Request",
    modalTitle: "Edit Example Profile",
    modalDescription:
      "Trigger a save or error while this modal is open to verify the top popup renders above the dialog backdrop.",
    saveInsideModal: "Save inside modal",
    close: "Close",
  },
  zh: {
    title: "顶部浮层保存与错误提示",
    help: "保存确认和错误提示会从页面顶部滑出，悬浮在顶栏和对话框之上，并在完成后自动淡出（悬停或聚焦时暂停）。包含交互操作的通知会保持显示，直到用户关闭。",
    triggerSaved: "显示保存提示",
    triggerError: "显示错误提示",
    triggerQueued: "显示待审批提示",
    openModal: "在对话框上方测试",
    clearAll: "清除提示",
    savedText: "更改已保存。",
    errorTitle: "无法保存更改",
    errorBody: "在你编辑期间该记录已发生变化，请刷新后再保存。",
    queuedTitle: "已提交负责人审批",
    queuedBody: "你的更改已提交给负责人审核，在批准前原内容保持不变。",
    viewRequest: "查看申请",
    modalTitle: "编辑示例资料",
    modalDescription:
      "在此对话框打开时触发保存或错误提示，可确认顶部提示悬浮在遮罩与对话框之上。",
    saveInsideModal: "在对话框中保存",
    close: "关闭",
  },
} as const;

export function TopToastRecipe({ locale }: { locale: "en" | "zh" }) {
  const t = copy[locale];
  const [savedCount, setSavedCount] = useState(0);
  const [errorOpen, setErrorOpen] = useState(false);
  const [queuedOpen, setQueuedOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);

  return (
    <section className="card mt-6 min-w-0 space-y-4 p-4 sm:p-5">
      <div>
        <h3 className="section-title">{t.title}</h3>
        <p className="muted mt-1">{t.help}</p>
        <p className="mt-2 font-mono text-xs text-slate-600">
          NotificationViewport · StatusToast · ToastCard
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="compact"
          onClick={() => setSavedCount((n) => n + 1)}
        >
          {t.triggerSaved}
        </Button>
        <Button
          size="compact"
          onClick={() => setErrorOpen(true)}
        >
          {t.triggerError}
        </Button>
        <Button
          size="compact"
          onClick={() => setQueuedOpen(true)}
        >
          {t.triggerQueued}
        </Button>
        <Button
          size="compact"
          onClick={() => setModalOpen(true)}
        >
          {t.openModal}
        </Button>
        {(savedCount > 0 || errorOpen || queuedOpen) && (
          <Button
            variant="ghost"
            size="compact"
            onClick={() => {
              setSavedCount(0);
              setErrorOpen(false);
              setQueuedOpen(false);
            }}
          >
            {t.clearAll}
          </Button>
        )}
      </div>

      {savedCount > 0 && (
        <StatusToast
          key={savedCount}
          tone="success"
          announcement="status"
          onDismiss={() => setSavedCount(0)}
        >
          {t.savedText}
        </StatusToast>
      )}
      {errorOpen && (
        <StatusToast
          tone="error"
          announcement="alert"
          title={t.errorTitle}
          onDismiss={() => setErrorOpen(false)}
        >
          {t.errorBody}
        </StatusToast>
      )}
      {queuedOpen && (
        <StatusToast
          tone="warning"
          announcement="status"
          title={t.queuedTitle}
          onDismiss={() => setQueuedOpen(false)}
          action={
            <button
              type="button"
              className="link text-xs font-semibold"
              onClick={() => setQueuedOpen(false)}
            >
              {t.viewRequest}
            </button>
          }
        >
          {t.queuedBody}
        </StatusToast>
      )}

      {modalOpen && (
        <Modal
          title={t.modalTitle}
          description={t.modalDescription}
          onClose={() => setModalOpen(false)}
          footer={
            <>
              <Button
                variant="primary"
                onClick={() => setSavedCount((n) => n + 1)}
              >
                {t.saveInsideModal}
              </Button>
              <Button onClick={() => setModalOpen(false)}>{t.close}</Button>
            </>
          }
        />
      )}
    </section>
  );
}
