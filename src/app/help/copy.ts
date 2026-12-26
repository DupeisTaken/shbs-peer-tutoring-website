import type { HelpArticle, HelpCategory, HelpLocale } from "~/lib/help/types";

export const helpCopy = {
  en: {
    title: "Help Center",
    subtitle: "Practical guides, annotated screens, and offline PDF handbooks.",
    intro:
      "Clear walkthroughs, reference notes, and troubleshooting for every role on the peer tutoring website.",
    home: "Back to your home",
    catalogue: "All guides",
    search: "Search guides",
    searchHint: "Try attendance, password, scheduling or approval",
    searchIndexLoading: "Loading full guide search…",
    searchIndexError:
      "Full guide search could not be loaded. Matching titles and summaries only.",
    searchIndexRetry: "Retry",
    audience: "Guide audience",
    allAudiences: "All available audiences",
    categories: "Browse by task",
    allCategories: "All tasks",
    results: "guides found",
    of: "of",
    reset: "Clear filters",
    empty: "No guides match these filters",
    emptyHelp: "Try a shorter phrase or clear the audience and task filters.",
    access:
      "The catalogue shows guides available to your current account. Independent tutor, crew and translation assignments add their own guides.",
    guest:
      "Reading as a visitor? Sign in to see guides for your account and roles.",
    signIn: "Sign in",
    open: "Read guide",
    steps: "steps",
    covers: "In This Guide",
    before: "Prerequisites",
    walkthrough: "Walkthrough",
    focus: "Look for",
    expected: "Expected Result",
    explanation: "How It Works",
    troubleshooting: "Troubleshooting",
    related: "Related Guides",
    openPage: "Open this page",
    privateLinkHint:
      "Use the complete link from your email to open your record. Keep that private link to yourself.",
    contents: "Contents",
    image: "Open full screenshot",
    screenshot: "Real development-server screenshot",
    english: "English screen",
    chinese: "Chinese screen",
    provenance: "Screenshot Details",
    provenanceHelp:
      "Screenshots use synthetic demonstration accounts on a real development server. They illustrate the saved release shown below; school settings and permissions can change the controls you see.",
    captured: "Captured",
    revision: "Source revision",
    release: "Release baseline",
    server: "Capture server",
    source: "View this catalogue on GitHub",
    downloads: "PDF Handbooks",
    downloadsHelp:
      "Download a PDF handbook for offline reading, including the cross-role Account Setup & Program Conventions guide and the collections available to your account. Each PDF is stamped with the download date and time.",
    download: "Download PDF",
    handbookHelp:
      "Staff can also distribute participant training handbooks from Management → Administration → PDF Handbooks. Administration and Head handbooks follow your current authority.",
    pdfLanguage: "PDF language",
    fallback:
      "This guide is shown in English. English and Chinese editions are currently available.",
    screenshotMissing:
      "This screen is awaiting a verified capture. Follow the named controls in the written steps.",
    print: "Print or save this guide",
    support:
      "Still stuck? Include the page, time and role when contacting program support. Keep account links, codes and participant details private.",
    categoriesMap: {
      start: "Join the Program",
      account: "Account & Access",
      sessions: "Tutoring & Patrol",
      operations: "Daily Coordination",
      administration: "Settings & Publishing",
    },
  },
  zh: {
    title: "帮助中心",
    subtitle: "实用操作指南、界面标注与离线 PDF 手册。",
    intro: "覆盖同伴辅导网站各角色的操作步骤、运作原理与问题排查。",
    home: "返回你的首页",
    catalogue: "全部指南",
    search: "搜索指南",
    searchHint: "例如：考勤、密码、排课或审批",
    searchIndexLoading: "正在加载完整指南搜索索引…",
    searchIndexError: "无法加载完整指南搜索索引，当前仅按标题和摘要筛选。",
    searchIndexRetry: "重试",
    audience: "指南适用对象",
    allAudiences: "所有可用对象",
    categories: "按任务浏览",
    allCategories: "全部任务",
    results: "篇指南符合条件",
    of: "/",
    reset: "清除筛选",
    empty: "没有符合筛选条件的指南",
    emptyHelp: "试试更简短的关键词，或清除适用对象与任务筛选。",
    access:
      "目录仅显示当前账号可用的指南。辅导伙伴、巡查成员与翻译分工各自决定相应指南的访问权限。",
    guest: "当前以访客身份阅读。登录后可查看适用于你的账号与职责的指南。",
    signIn: "登录",
    open: "阅读指南",
    steps: "个步骤",
    covers: "本指南包括",
    before: "准备工作",
    walkthrough: "操作步骤",
    focus: "请找到",
    expected: "预期结果",
    explanation: "运作原理",
    troubleshooting: "问题排查",
    related: "相关指南",
    openPage: "打开相关页面",
    privateLinkHint:
      "请通过邮件中的完整私密链接打开你的记录，并妥善保管该链接。",
    contents: "目录",
    image: "打开完整截图",
    screenshot: "真实开发服务器截图",
    english: "英文界面",
    chinese: "中文界面",
    provenance: "截图说明",
    provenanceHelp:
      "截图来自真实开发服务器上的合成演示账号，对应下方标明的版本。学校配置与权限可能使你看到的控件有所不同。",
    captured: "截图时间",
    revision: "源代码版本",
    release: "发布版本基线",
    server: "截图服务器",
    source: "在 GitHub 查看本目录",
    downloads: "PDF 操作手册",
    downloadsHelp:
      "下载 PDF 操作手册以便离线阅读，包含适用于所有角色的《账号设置与项目规范指南》及你当前可用指南集，并附带下载时的日期与时间。",
    download: "下载 PDF",
    handbookHelp:
      "工作人员也可在“管理区 → 系统管理 → PDF 操作手册”分发参与者培训手册。审核与负责人手册按当前管理权限提供。",
    pdfLanguage: "PDF 语言",
    fallback: "本指南以英文显示。目前提供英文与中文版本。",
    screenshotMissing:
      "此界面正在等待经过核验的截图。请按文字步骤中列出的控件操作。",
    print: "打印或保存本指南",
    support:
      "仍需帮助时，请向项目支持提供页面、时间与职责。请勿公开账号链接、验证码或参与者详情。",
    categoriesMap: {
      start: "加入项目",
      account: "账号与访问",
      sessions: "辅导与巡查",
      operations: "日常协调",
      administration: "设置与发布",
    },
  },
} as const;

/** An explicit task category changes discoverability, never role access.
 * Existing guides retain their audience default until deliberately classified. */
export function helpCategory(
  article: Pick<HelpArticle, "audience" | "category">,
): HelpCategory {
  if (article.category) return article.category;
  const { audience } = article;
  if (audience === "public") return "start";
  if (audience === "account" || audience === "observer") return "account";
  if (["student", "tutor", "crew"].includes(audience)) return "sessions";
  return audience === "staff" ? "operations" : "administration";
}

export function captureDate(value: string, locale: HelpLocale): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? value
    : new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeZone: "Asia/Shanghai",
      }).format(date);
}
