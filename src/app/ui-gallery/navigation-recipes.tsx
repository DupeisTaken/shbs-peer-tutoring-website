"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { BackButton } from "~/app/_components/back-button";
import { PublicHeaderFrame } from "~/app/_components/public-header";
import { useBranding } from "~/app/_components/branding-provider";
import { PageContentsNav } from "~/app/_components/page-contents-nav";
import { SectionLinks } from "~/app/_components/section-links";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import { Button } from "~/app/_components/ui/button";
import { FormActions } from "~/app/_components/ui/patterns";

/** Navigation has real destinations; the local step demo never submits identity
 * data. Feature flows own proof invalidation, retained fields and server validation. */
export function NavigationRecipes({ locale }: { locale: "en" | "zh" }) {
  const t = useTranslations("registrationFlow");
  const { APP_TITLE } = useBranding();
  const [alternateTheme, setAlternateTheme] = useState(false);
  const [backCount, setBackCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const steps = [t("identityTitle"), t("verifyTitle"), t("passwordTitle")];
  const zh = locale === "zh";
  return (
    <section
      data-theme={alternateTheme ? "emerald" : undefined}
      className="card min-w-0 space-y-5 overflow-hidden p-5 sm:p-6"
    >
      <h2 className="section-title">
        {zh ? "导航与注册步骤" : "Navigation and registration steps"}
      </h2>
      <p className="muted">
        {zh
          ? "页面链接保留浏览器历史；公开子页标题栏左侧提供紧凑的圆形返回按钮（返回上一页或回退到主页）。BrandMark 使用官方 PT 标志，.skip-link 在键盘聚焦时显示。标题栏偏好控件为本地示例；上方语言选择器翻译整个示例。"
          : "Page links preserve browser history; public subpage headers place a compact circular back button beside the logo (returning to the last in-app page or falling back safely). BrandMark renders the official PT logo and .skip-link reveals on keyboard focus. Header preferences are local examples; the gallery language selector translates this preview."}
      </p>
      <code className="block text-xs break-words text-slate-500">
        PublicHeaderFrame · BackButton · BrandMark · .skip-link · SectionLinks ·
        PageContentsNav · RegistrationProgress
      </code>
      <PublicHeaderFrame
        title={APP_TITLE}
        sticky={false}
        skipLabel={zh ? "跳到主要内容" : "Skip to main content"}
        skipToId="ui-gallery-main"
        back={
          <BackButton
            label={zh ? "返回上一页" : "Go back"}
            onClick={() => setBackCount((count) => count + 1)}
          />
        }
        onDesktopBack={() => setBackCount((count) => count + 1)}
        help={
          <Link
            href="/help"
            className="btn-secondary btn-sm min-h-11 lg:min-h-8 lg:py-0"
          >
            {zh ? "帮助中心" : "Help Center"}
          </Link>
        }
        language={
          <select
            key={locale}
            aria-label={zh ? "示例标题栏语言" : "Example header language"}
            defaultValue={locale}
            className="select control-compact field-auto h-11 py-0 text-[13px] font-medium text-slate-700 lg:h-8"
          >
            <option value="en">English</option>
            <option value="zh">中文</option>
          </select>
        }
        theme={
          <Button
            size="compact"
            aria-pressed={alternateTheme}
            onClick={() => setAlternateTheme((value) => !value)}
          >
            {zh ? "示例主题" : "Example theme"}
          </Button>
        }
      />
      {backCount > 0 ? (
        <p role="status" className="muted text-xs">
          {zh
            ? `已触发本地返回示例（${backCount} 次）`
            : `Local back preview triggered (${backCount})`}
        </p>
      ) : null}
      <SectionLinks
        label={zh ? "导航示例" : "Navigation example"}
        currentHref="/ui-gallery"
        items={[
          { href: "/ui-gallery", label: zh ? "组件展示" : "UI gallery" },
          {
            href: "/register",
            label: zh ? "邀请注册" : "Invitation registration",
          },
        ]}
      />
      <div className="grid gap-6 rounded-lg border border-slate-200 bg-slate-50/70 p-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
        <PageContentsNav
          label={zh ? "目录示例" : "Contents Example"}
          variant="plain"
          headingAs="p"
          sticky={false}
          items={[
            {
              id: "ui-gallery-contents-overview",
              title: zh ? "概览" : "Overview",
            },
            {
              id: "ui-gallery-contents-steps",
              title: zh ? "操作步骤" : "Walkthrough",
            },
          ]}
        />
        <div className="space-y-3">
          <section
            id="ui-gallery-contents-overview"
            className="rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500"
          >
            <p className="font-semibold text-slate-900">
              {zh ? "概览" : "Overview"}
            </p>
            <p className="mt-1 text-slate-600">
              {zh
                ? "点击左侧目录直接跳转并移动焦点，不会修改网址或增加浏览器返回记录。"
                : "Selecting an item jumps below any sticky header and moves focus without changing the URL or browser Back history."}
            </p>
          </section>
          <section
            id="ui-gallery-contents-steps"
            className="rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500"
          >
            <p className="font-semibold text-slate-900">
              {zh ? "操作步骤" : "Walkthrough"}
            </p>
            <p className="mt-1 text-slate-600">
              {zh
                ? "各章节仍保留 id，外部直达链接可正常定位。"
                : "Sections keep their ids so external deep links continue working."}
            </p>
          </section>
        </div>
      </div>
      <RegistrationProgress
        steps={steps}
        current={current}
        title={steps[current]!}
        busy={false}
      />
      <FormActions>
        <Button
          disabled={current === 0}
          onClick={() => setCurrent((step) => step - 1)}
        >
          {t("back")}
        </Button>
        <Button
          variant="primary"
          disabled={current === steps.length - 1}
          onClick={() => setCurrent((step) => step + 1)}
        >
          {zh ? "下一步（示例）" : "Next step (example)"}
        </Button>
      </FormActions>
    </section>
  );
}
