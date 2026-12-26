"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { BackButton } from "~/app/_components/back-button";
import { HelpLink } from "~/app/_components/help-link";
import { PublicHeaderFrame } from "~/app/_components/public-header";
import { useBranding } from "~/app/_components/branding-provider";
import { PageContentsNav } from "~/app/_components/page-contents-nav";
import { NavSidebarScrollShell } from "~/app/_components/nav-sidebar-scroll";
import { SectionLinks } from "~/app/_components/section-links";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import { Button } from "~/app/_components/ui/button";
import { FormPositionBar } from "~/app/_components/ui/form-position-bar";
import { FormActions } from "~/app/_components/ui/patterns";
import { WorkspaceSwitcher } from "~/app/_components/workspace-switcher";

/** Navigation has real destinations; the local step demo never submits identity
 * data. Feature flows own proof invalidation, retained fields and server validation. */
export function NavigationRecipes({ locale }: { locale: "en" | "zh" }) {
  const t = useTranslations("registrationFlow");
  const { APP_TITLE } = useBranding();
  const [alternateTheme, setAlternateTheme] = useState(false);
  const [backCount, setBackCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const [demoInvalid, setDemoInvalid] = useState(false);
  const demoFormRef = useRef<HTMLDivElement>(null);
  const steps = [t("identityTitle"), t("verifyTitle"), t("passwordTitle")];
  const zh = locale === "zh";

  const workspaceItems = [
    {
      id: "management" as const,
      href: "/admin",
      label: zh ? "管理区" : "Management",
      group: "workspaces" as const,
    },
    {
      id: "tutee" as const,
      href: "/student",
      label: zh ? "学习伙伴" : "Tutee",
      group: "workspaces" as const,
    },
    {
      id: "crew" as const,
      href: "/patrol",
      label: zh ? "巡查队" : "Crew",
      group: "workspaces" as const,
    },
    {
      id: "home" as const,
      href: "/",
      label: zh ? "项目主页" : "Program Home",
      group: "general" as const,
    },
    {
      id: "help" as const,
      href: "/help",
      label: zh ? "帮助中心" : "Help Center",
      group: "general" as const,
    },
  ];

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
          ? "页面链接保留浏览器历史。公开子页标题栏在桌面端（lg+）将返回箭头整合进 [ < [PT] 标题 ] 无边框返回锁标，在窄屏（<lg）于首行左侧放置圆形返回按钮；帮助中心入口使用圆形 ? HelpLink，已登录工作区通过 WorkspaceHeader 与 WorkspaceSwitcher 展示 [PT] 当前工作区 ⌄ 切换菜单。BrandMark 使用官方 PT 标志，.skip-link 在键盘聚焦时显示。标题栏偏好控件为本地示例；上方语言选择器翻译整个示例。"
          : "Page links preserve browser history. Public subpage headers integrate a subtle [ < [PT] Title ] back lockup on desktop (lg+) and a circular < back button on mobile (<lg); Help Center uses the circular ? HelpLink; signed-in areas use WorkspaceHeader with WorkspaceSwitcher ([PT] Title ⌄). BrandMark renders the official PT logo and .skip-link reveals on keyboard focus. Header preferences are local examples; the gallery language selector translates this preview."}
      </p>
      <code className="block text-xs break-words text-slate-500">
        PublicHeaderFrame · BackButton · HelpLink · WorkspaceHeader ·
        WorkspaceSwitcher · BrandMark · .skip-link · SectionLinks ·
        PageContentsNav · NavSidebarScrollShell · FormPositionBar ·
        RegistrationProgress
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
        help={<HelpLink label={zh ? "帮助中心" : "Help Center"} />}
        language={
          <select
            key={locale}
            aria-label={zh ? "示例标题栏语言" : "Example header language"}
            defaultValue={locale}
            className="select control-compact field-auto h-11 py-0 text-base font-medium text-slate-700 lg:h-8 lg:text-[13px]"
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

      <div className="space-y-2">
        <p className="eyebrow">
          {zh
            ? "已登录工作区标题栏与切换器（WorkspaceHeader / WorkspaceSwitcher）"
            : "Signed-in workspace header & switcher (WorkspaceHeader / WorkspaceSwitcher)"}
        </p>
        <div className="w-full rounded-lg border border-slate-200 border-t-[2.5px] border-t-[color:var(--action-background)] bg-white/95 shadow-[0_1px_3px_rgba(15,23,42,0.06)]">
          <div className="flex min-w-0 flex-col gap-1.5 px-3 py-2 sm:px-4 lg:flex-row lg:items-center lg:gap-0 lg:px-4 lg:py-2">
            <div className="flex min-w-0 items-center justify-center lg:contents">
              <WorkspaceSwitcher
                href="/dashboard"
                title={zh ? "辅导伙伴" : "Tutor"}
                items={workspaceItems}
                menuLabel={zh ? "切换工作区（示例）" : "Switch workspace (example)"}
                workspacesGroupLabel={zh ? "工作区" : "Workspaces"}
                generalGroupLabel={zh ? "通用" : "General"}
              />
            </div>
            <div aria-hidden="true" className="h-px bg-slate-100 lg:hidden" />
            <div aria-hidden="true" className="hidden lg:block lg:flex-1" />
            <div className="flex min-w-0 flex-wrap items-center gap-2 lg:contents">
              <div className="flex shrink-0 items-center gap-1 lg:gap-2">
                <HelpLink label={zh ? "帮助中心" : "Help Center"} />
              </div>
              <span
                aria-hidden="true"
                className="hidden h-5 w-px shrink-0 bg-slate-200 lg:mx-2 lg:block"
              />
              <span className="ml-auto text-xs font-medium text-slate-600 lg:ml-0">
                {zh ? "示例账号 · 辅导伙伴" : "Sample User · Tutor"}
              </span>
            </div>
          </div>
        </div>
      </div>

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
      <div className="space-y-2">
        <p className="eyebrow">
          {zh
            ? "管理侧栏零占位滚动轨与对齐（NavSidebarScrollShell）"
            : "Management sidebar zero-gutter scroll seam & flush alignment (NavSidebarScrollShell)"}
        </p>
        <div className="flex h-72 gap-6 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <NavSidebarScrollShell
            padded={false}
            label={zh ? "示例管理侧栏" : "Example management sidebar"}
          >
            <div className="space-y-3">
              <div>
                <p className="px-3 py-1 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  {zh ? "首页" : "Home"}
                </p>
                <div className="space-y-0.5">
                  <span className="nav-link nav-link-active">
                    {zh ? "仪表盘" : "Dashboard"}
                  </span>
                  <span className="nav-link">{zh ? "消息" : "Messages"}</span>
                  <span className="nav-link">
                    {zh ? "公告" : "Announcements"}
                  </span>
                </div>
              </div>
              <div>
                <p className="px-3 py-1 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  {zh ? "待办队列" : "Action Queue"}
                </p>
                <div className="space-y-0.5">
                  <span className="nav-link">
                    <span className="min-w-0 flex-1">
                      {zh ? "动态" : "Activity"}
                    </span>
                    <span
                      aria-hidden="true"
                      className="ml-auto shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] leading-none font-semibold text-amber-900 tabular-nums"
                    >
                      1
                    </span>
                  </span>
                  <span className="nav-link">
                    <span className="min-w-0 flex-1">
                      {zh ? "报名申请" : "Signup Requests"}
                    </span>
                    <span
                      aria-hidden="true"
                      className="ml-auto shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] leading-none font-semibold text-amber-900 tabular-nums"
                    >
                      3
                    </span>
                  </span>
                  <span className="nav-link">
                    {zh ? "辅导伙伴申请" : "Tutor Applications"}
                  </span>
                  <span className="nav-link">
                    {zh ? "考勤异常标记" : "Attendance Flags"}
                  </span>
                </div>
              </div>
              <div>
                <p className="px-3 py-1 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  {zh ? "课程与记录" : "Sessions"}
                </p>
                <div className="space-y-0.5">
                  <span className="nav-link">{zh ? "结对" : "Pairings"}</span>
                  <span className="nav-link">
                    {zh ? "考勤提交记录" : "Attendance Submissions"}
                  </span>
                  <span className="nav-link">
                    {zh ? "服务时数" : "Service Hours"}
                  </span>
                  <span className="nav-link">
                    {zh ? "辅导伙伴会议" : "Tutor Meetings"}
                  </span>
                </div>
              </div>
              <div>
                <p className="px-3 py-1 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  {zh ? "系统配置" : "Configuration"}
                </p>
                <div className="space-y-0.5">
                  <span className="nav-link">
                    {zh ? "项目设置" : "Program Settings"}
                  </span>
                  <span className="nav-link">
                    {zh ? "报名表单" : "Signup Forms"}
                  </span>
                  <span className="nav-link">
                    {zh ? "政策文件" : "Policy Documents"}
                  </span>
                </div>
              </div>
            </div>
          </NavSidebarScrollShell>
          <div className="scrollbar-hidden min-w-0 flex-1 space-y-3 overflow-y-auto">
            <div className="card p-4">
              <p className="text-sm font-semibold text-slate-900">
                {zh ? "与顶栏右侧精准齐平" : "Flush right-edge alignment"}
              </p>
              <p className="muted mt-1 text-xs">
                {zh
                  ? "隐藏原生滚动条并改用接缝细轨与淡入淡出遮罩后，侧栏文字不再被挤压，右侧卡片与顶栏边缘精准对齐。"
                  : "Suppressing classic OS scrollbars in favor of the seam position rail and edge fades preserves full nav label width and flush right-edge alignment."}
              </p>
            </div>
            <div className="card p-4">
              <p className="text-sm font-semibold text-slate-900">
                {zh ? "静止隐形、滚动浮现" : "Invisible at rest, quiet on scroll"}
              </p>
              <p className="muted mt-1 text-xs">
                {zh
                  ? "边缘采用柔和画布淡出过渡，中性半透明指示条仅在滚动或悬停边缘时轻柔浮现，不破坏留白节奏。"
                  : "Soft canvas edge fades signal overflow while a neutral overlay pill appears only during active scroll or seam hover, leaving resting whitespace clean."}
              </p>
            </div>
          </div>
        </div>
      </div>

      <div
        ref={demoFormRef}
        className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="eyebrow">
            {zh
              ? "表单纵向定位与校验提示栏（FormPositionBar）"
              : "Form vertical position & validation alerts (FormPositionBar)"}
          </p>
          <Button
            size="compact"
            aria-pressed={demoInvalid}
            onClick={() => setDemoInvalid((value) => !value)}
          >
            {zh
              ? demoInvalid
                ? "清除示例校验提示"
                : "模拟待完善校验"
              : demoInvalid
                ? "Clear sample validation"
                : "Simulate validation issues"}
          </Button>
        </div>
        <div className="grid gap-6 sm:grid-cols-[12rem_minmax(0,1fr)]">
          <FormPositionBar
            placement="inline"
            formRef={demoFormRef}
            sections={[
              {
                id: "ui-gallery-form-identity",
                label: zh ? "基本信息" : "Identity",
              },
              {
                id: "ui-gallery-form-subjects",
                label: zh ? "科目选择" : "Subjects",
              },
              {
                id: "ui-gallery-form-agreement",
                label: zh ? "政策同意" : "Agreement",
              },
            ]}
          />
          <div className="space-y-2.5">
            <div
              id="ui-gallery-form-identity"
              className="rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-600 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
            >
              <p className="font-semibold text-slate-900">
                {zh ? "基本信息" : "Identity"}
              </p>
              <input
                type="text"
                readOnly
                value={demoInvalid ? "" : zh ? "示例姓名" : "Sample Name"}
                aria-label={zh ? "示例基本信息字段" : "Sample identity field"}
                aria-invalid={demoInvalid ? true : undefined}
                className="input control-compact mt-2 w-full"
              />
            </div>
            <div
              id="ui-gallery-form-subjects"
              className="rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-600 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
            >
              <p className="font-semibold text-slate-900">
                {zh ? "科目选择" : "Subjects"}
              </p>
              <p className="mt-2">
                {zh
                  ? "宽屏时安静地停留在表单左侧留白中，顶部浮层完全留给通知。"
                  : "Sits quietly in the outer margin on wide screens while keeping the top floating zone exclusively for notifications."}
              </p>
            </div>
            <div
              id="ui-gallery-form-agreement"
              className="rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-600 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
            >
              <p className="font-semibold text-slate-900">
                {zh ? "政策同意" : "Agreement"}
              </p>
              <div
                data-invalid={demoInvalid ? "true" : undefined}
                className={
                  demoInvalid
                    ? "field-group-invalid mt-2 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
                    : "mt-2 text-slate-600 focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
                }
              >
                {zh ? "政策确认状态" : "Policy consent status"}
              </div>
            </div>
          </div>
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
