import { helpText as t, type HelpText } from "./types";

export const HELP_ACCOUNT_SETUP_HANDBOOK = "account-setup" as const;

export const accountSetupHandbookTitle: HelpText = t(
  "Account Setup & Program Conventions",
  "账号设置与项目规范指南",
);

export const accountSetupHandbookSummary: HelpText = t(
  "All 8 account paths, tutor onboarding deep dive, attendance hours formula, and program conventions.",
  "涵盖全角色 8 种账号路径、辅导伙伴上手全流程、考勤服务时数公式与核心项目规范。",
);

/** Explicit allowlist of synthetic onboarding figures permitted in the public
 * Account Setup & Program Conventions PDF (zero staff/admin/head or private views). */
export const ALLOWED_ONBOARDING_FIGURES: ReadonlySet<string> = new Set<string>([
  "choose-registration-step-1",
  "apply-tutor-step-1",
  "accept-invitation-step-1",
  "start-tutoring-step-1",
  "tutor-subject-qualifications-step-1",
  "tutor-availability-step-1",
  "tutor-pairing-time-step-1",
  "record-attendance-step-1",
  "tutor-interviews-step-1",
]);

export type AccountPathMatrixRow = {
  role: HelpText;
  entryRoute: HelpText;
  grantMethod: HelpText;
  workspace: HelpText;
  keyRule: HelpText;
};

export type CodeTypeComparison = {
  id: "green" | "blue";
  badge: HelpText;
  title: HelpText;
  placeholder: string;
  format: HelpText;
  ttlAndLimits: HelpText;
  usedFor: HelpText;
  browserNote: HelpText;
};

export type GuideSubBlock = {
  heading: HelpText;
  summary?: HelpText;
  bullets: HelpText[];
  callout?: {
    tone: "accent" | "emerald" | "amber";
    title: HelpText;
    body: HelpText;
  };
  figureId?: string;
};

export type TutorControlCard = {
  number: string;
  title: HelpText;
  tag: HelpText;
  summary: HelpText;
  bullets: HelpText[];
};

export type HoursExampleRow = {
  scenario: HelpText;
  duration: HelpText;
  presentTutees: HelpText;
  roundedDuration: HelpText;
  serviceHours: HelpText;
  reason: HelpText;
};

export type RoleWalkthroughCard = {
  role: HelpText;
  route: HelpText;
  summary: HelpText;
  steps: HelpText[];
  watchOut: HelpText;
};

export type ConventionBlock = {
  title: HelpText;
  myth: HelpText;
  reality: HelpText;
  details: HelpText[];
};

export type AccountSetupGuideContent = {
  cover: {
    kicker: HelpText;
    title: HelpText;
    subtitle: HelpText;
    audienceNote: HelpText;
    provenanceNote: HelpText;
  };
  toc: {
    id: string;
    number: string;
    title: HelpText;
    subtitle: HelpText;
  }[];
  matrixSection: {
    id: string;
    kicker: HelpText;
    title: HelpText;
    intro: HelpText;
    headers: {
      role: HelpText;
      entryRoute: HelpText;
      grantMethod: HelpText;
      workspace: HelpText;
      keyRule: HelpText;
    };
    rows: AccountPathMatrixRow[];
    callout: {
      title: HelpText;
      body: HelpText;
    };
  };
  section1: {
    id: string;
    kicker: HelpText;
    title: HelpText;
    intro: HelpText;
    codeComparisonTitle: HelpText;
    codeComparisonIntro: HelpText;
    codeTypes: [CodeTypeComparison, CodeTypeComparison];
    codeLabels: {
      format: HelpText;
      limits: HelpText;
      usedFor: HelpText;
      browser: HelpText;
    };
    blocks: GuideSubBlock[];
  };
  section2: {
    id: string;
    kicker: HelpText;
    title: HelpText;
    intro: HelpText;
    onboardingHeading: HelpText;
    onboardingIntro: HelpText;
    onboardingSteps: {
      step: string;
      title: HelpText;
      detail: HelpText;
      figureId?: string;
    }[];
    controlsHeading: HelpText;
    controlsIntro: HelpText;
    controls: TutorControlCard[];
    controlsCallout: {
      title: HelpText;
      body: HelpText;
    };
    controlsFigureId: string;
    dailyBlocks: GuideSubBlock[];
    hoursSection: {
      heading: HelpText;
      intro: HelpText;
      formulaLabel: HelpText;
      formula: HelpText;
      roundingRule: HelpText;
      tableHeaders: {
        scenario: HelpText;
        duration: HelpText;
        presentTutees: HelpText;
        roundedDuration: HelpText;
        serviceHours: HelpText;
        reason: HelpText;
      };
      examples: HoursExampleRow[];
      bucketsHeading: HelpText;
      buckets: {
        title: HelpText;
        rule: HelpText;
      }[];
      figureId?: string;
    };
  };
  section3: {
    id: string;
    kicker: HelpText;
    title: HelpText;
    intro: HelpText;
    roles: RoleWalkthroughCard[];
  };
  section4: {
    id: string;
    kicker: HelpText;
    title: HelpText;
    intro: HelpText;
    mythLabel: HelpText;
    realityLabel: HelpText;
    conventions: ConventionBlock[];
  };
};

export const accountSetupGuideContent: AccountSetupGuideContent = {
  cover: {
    kicker: t("SHBS PEER TUTORING · OFFICIAL GUIDE", "SHBS 同伴辅导 · 项目指南"),
    title: accountSetupHandbookTitle,
    subtitle: t(
      "Complete onboarding reference for all 8 account types, with a Tutor deep dive and key program rules.",
      "涵盖全部 8 种账号路径的完整上手参考，重点解析辅导伙伴日常规范与核心项目规则。",
    ),
    audienceNote: t(
      "Public reference edition — safe to share with applicants, new participants, tutors, Crew members, alumni, and staff.",
      "公开参考版本 — 可直接分享给申请人、新参与者、辅导伙伴、巡查成员、往届校友及工作人员。",
    ),
    provenanceNote: t(
      "Reading this guide explains how the website works and never grants permissions on its own. Actual controls depend on your live account access and school settings.",
      "阅读本指南仅说明网站运作方式，本身不会授予任何权限。实际可见控件取决于你当前的实时账号权限与学校配置。",
    ),
  },
  toc: [
    {
      id: "quick-reference",
      number: "00",
      title: t("All 8 Account Paths at a Glance", "全部 8 种账号路径一览表"),
      subtitle: t(
        "Entry routes, grant methods, workspaces, and the #1 rule for each role.",
        "各角色的入口路径、授权方式、主要工作区与关键规则。",
      ),
    },
    {
      id: "setup-essentials",
      number: "01",
      title: t("Universal Setup Essentials & Two Code Types", "通用账号设置要点与两类验证码"),
      subtitle: t(
        "Green 5-character invitation codes vs. Blue 6-digit email verification codes, first-login profile completion, passwords, 2FA, and emails.",
        "绿色 5 位邀请码与蓝色 6 位邮箱验证码对比、首次登录补全必填信息、密码、双重验证与关联邮箱。",
      ),
    },
    {
      id: "tutor-deep-dive",
      number: "02",
      title: t("Tutor Setup, Onboarding & Daily Conventions", "辅导伙伴账号设置、上手与日常规范（重点）"),
      subtitle: t(
        "Interview-to-dashboard flow, the 3 separate tutor controls, pairing groups, reschedules, holidays/pauses, attendance flags, and the exact service hours formula.",
        "从申请面试到工作台的完整流程、三项独立控制项、合并分组、改期与暂停、考勤标记及精确服务时数公式。",
      ),
    },
    {
      id: "other-roles",
      number: "03",
      title: t("Setup Walkthroughs for Every Other Role", "其他所有角色的账号设置说明"),
      subtitle: t(
        "Tutee, Crew, Viewer, Staff (Coordinator/Admin/Head), Translator, Alumni History Claim, and Existing-Account Add Access.",
        "学习伙伴、巡查成员、观察员、工作人员（协调员、管理员、负责人）、翻译、校友历史认领及已有账号添加权限。",
      ),
    },
    {
      id: "program-conventions",
      number: "04",
      title: t("Key Program Conventions & Common Misconceptions", "核心项目规范与常见误解说明"),
      subtitle: t(
        "Independent roles, application vs. login stages, room modes, program timezone, policies, and School Departure.",
        "独立身份边界、申请与登录阶段区分、教室模式、项目时区、政策文件与离校记录。",
      ),
    },
  ],
  matrixSection: {
    id: "quick-reference",
    kicker: t("QUICK REFERENCE", "简要参考"),
    title: t("All 8 Account Paths at a Glance", "全部 8 种账号路径一览表"),
    intro: t(
      "Every person should maintain one account and attach additional roles to it. Use this matrix to choose the exact starting route for your situation.",
      "每位参与者只应使用一个主账号，并在需要时为同一账号添加额外身份。请按你的实际情况选择对应入口。",
    ),
    headers: {
      role: t("Role / Path", "角色 / 路径"),
      entryRoute: t("Entry Route", "入口路径"),
      grantMethod: t("How Access Is Granted", "授权与开通方式"),
      workspace: t("Workspace", "主要工作区"),
      keyRule: t("Key Rule to Remember", "必须注意的关键规则"),
    },
    rows: [
      {
        role: t("1. Tutee", "1. 学习伙伴"),
        entryRoute: t(
          "/tutee-signup\n(legacy /signup)",
          "/tutee-signup\n（旧路径 /signup）",
        ),
        grantMethod: t(
          "Signed-out visitors: public recruitment form + 6-digit blue email code (or invitation code if issued). Verified signed-in accounts: submit and confirm directly with no email code.",
          "未登录访客：公开招募表单 + 蓝色 6 位邮箱验证码（或工作人员签发的邀请码）。已完成验证的已登录账号：直接提交并确认，无需邮箱验证码。",
        ),
        workspace: t("/student", "/student 学习伙伴页"),
        keyRule: t(
          "Verification deadline (default 7 days, configurable in Program Settings) starts at first assignment and is not extended by resends; queue priority starts on first save.",
          "首次分配起开启核验期限（默认 7 天，可在项目设置中配置；重发不延期）；首次保存即记录排队优先级。",
        ),
      },
      {
        role: t("2. Tutor", "2. 辅导伙伴"),
        entryRoute: t(
          "/tutor-signup →\n/register-account",
          "/tutor-signup →\n/register-account",
        ),
        grantMethod: t(
          "Panel interview (3-8 active tutors, including an Admin/Head chair) → chair approval auto-issues email-bound 5-char green code (or links verified existing account).",
          "面试小组（3-8 名活跃辅导伙伴，其中 1 名管理员或负责人担任组长）通过后自动签发绑定邮箱的绿色 5 位邀请码（或直接关联已验证账号）。",
        ),
        workspace: t("/dashboard", "/dashboard 工作台"),
        keyRule: t(
          "Must complete required profile information (at least 1 weekday slot + 0-4 preferred sessions) and accept Tutor Policy.",
          "首次登录须补全必填信息（至少 1 个工作日时段与 0-4 节期望周课次）并签署辅导伙伴政策。",
        ),
      },
      {
        role: t("3. Crew", "3. 巡查成员"),
        entryRoute: t(
          "/crew-signup →\n/register-account",
          "/crew-signup →\n/register-account",
        ),
        grantMethod: t(
          "Signed-out visitors: public application → staff review → status check → 5-char green invitation code. Verified signed-in accounts: apply and check status directly, then click Activate Crew access once approved.",
          "未登录访客：公开申请 → 工作人员审核 → 查询申请状态 → 领取绿色 5 位邀请码。已完成验证的已登录账号：直接申请并查看实时状态，获批后点击「启用巡查队权限」。",
        ),
        workspace: t("/patrol", "/patrol 巡查工作区"),
        keyRule: t(
          "0.5 h per eligible patrol sweep (20-min cooldown); tracked separately from tutoring hours.",
          "每次有效巡查计 0.5 小时（20 分钟冷却）；与辅导服务时数独立分列统计。",
        ),
      },
      {
        role: t("4. Viewer", "4. 观察员"),
        entryRoute: t("/viewer-signup", "/viewer-signup"),
        grantMethod: t(
          "Self-registration when enabled + 6-digit blue email verification (for new read-only accounts; already-signed-in users see a workspace/sign-out notice).",
          "开放期间自主注册并通过蓝色 6 位邮箱验证（仅用于创建新的只读账号；已登录用户会看到返回工作区或退出登录的提示）。",
        ),
        workspace: t("/admin (read-only)", "/admin 项目概览（只读）"),
        keyRule: t(
          "Email-only login (no username). Exclusive role: cannot combine with active participant or staff roles.",
          "仅用邮箱登录（无用户名）。独立身份：不可与活跃参与者或管理身份同时持有。",
        ),
      },
      {
        role: t("5. Staff (Coordinator, Admin, Head)", "5. 工作人员（协调员、管理员、负责人）"),
        entryRoute: t(
          "/register-account or\nAdd Access",
          "/register-account 或\n「添加权限」",
        ),
        grantMethod: t(
          "Admin/Head issues 5-char green Coordinator or Admin code. Head transfer ONLY via password-confirmed Make Head on an Admin or Coordinator.",
          "管理员或负责人签发协调员/管理员绿色 5 位邀请码；负责人交接仅能通过对现有管理员或协调员账号执行密码确认的「设为负责人」完成。",
        ),
        workspace: t("/admin", "/admin 管理区"),
        keyRule: t(
          "Never a code for Head. Management rank does not automatically grant Tutor, Tutee, Crew, or Translator access.",
          "负责人永不使用邀请码。管理职级不会自动授予辅导伙伴、学习伙伴、巡查或翻译权限。",
        ),
      },
      {
        role: t("6. Translator", "6. 翻译成员"),
        entryRoute: t("/localization", "/localization"),
        grantMethod: t(
          "Admin/Head assigns the Translator badge directly to an existing account (no code).",
          "管理员或负责人直接在现有账号上分配翻译权限标记（无需邀请码）。",
        ),
        workspace: t("/localization", "/localization 翻译工作区"),
        keyRule: t(
          "Independent of management rank and participant roles; works on existing login.",
          "独立于管理职级与参与身份，直接使用现有账号登录进入。",
        ),
      },
      {
        role: t("7. History-Only Alumni Claim", "7. 校友历史记录认领"),
        entryRoute: t("/history/claim", "/history/claim"),
        grantMethod: t(
          "7-day private email link sent by staff to claim archived personal records.",
          "工作人员发送的 7 天有效私密邮件链接，用于认领个人历史记录。",
        ),
        workspace: t("/history (read-only)", "/history 历史记录（只读）"),
        keyRule: t(
          "Read-only archive with zero current enrollment; does not re-enroll you as active.",
          "仅开放只读个人历史档案，不包含任何当前学期参与资格。",
        ),
      },
      {
        role: t("8. Existing Account — Add Access", "8. 已有账号 — 添加权限"),
        entryRoute: t("/my-account#account-access", "/my-account#account-access"),
        grantMethod: t(
          "Sign in first, open Account Settings → Add Access with an Invitation, and redeem your 5-char green code.",
          "先登录现有账号，打开「账号设置 → 使用邀请码添加权限」，输入绿色 5 位邀请码。",
        ),
        workspace: t("Workspace switcher", "顶部工作区切换器"),
        keyRule: t(
          "NEVER create a duplicate account when adding a second role (e.g. Tutee becoming Tutor or Staff).",
          "新增第二重身份（如学习伙伴成为辅导伙伴或工作人员）时，切勿重复注册新账号。",
        ),
      },
    ],
    callout: {
      title: t("One Person, One Account", "一人一账号原则"),
      body: t(
        "Already have an account from an earlier semester or another role? Sign in and open Account Settings → Add Access with an Invitation, or visit /my-account#account-access directly, instead of registering again. Duplicate accounts split your service hours and history across separate records.",
        "如果你在往届学期或其它角色中已有账号，请先登录并通过「账号设置 → 使用邀请码添加权限」（或直接访问 /my-account#account-access）绑定新权限，切勿重新注册。重复账号会导致你的服务时数与历史记录分开留在不同档案中。",
      ),
    },
  },
  section1: {
    id: "setup-essentials",
    kicker: t("SECTION 01 · UNIVERSAL FOUNDATIONS", "第 01 节 · 通用基础"),
    title: t("Universal Setup Essentials & Two Code Types", "通用账号设置要点与两类验证码"),
    intro: t(
      "Every account uses the same code verification, first-login profile completion, and security controls. Understanding the difference between green and blue codes prevents almost all setup errors.",
      "所有账号共用同一套验证码、首次登录资料补全与安全设置机制。分清绿色邀请码与蓝色邮箱验证码，可避免绝大多数注册与登录问题。",
    ),
    codeComparisonTitle: t(
      "Two Code Types: Green Invitation vs. Blue Email Verification",
      "两类代码对比：绿色邀请码 vs. 蓝色邮箱验证码",
    ),
    codeComparisonIntro: t(
      "Both site inputs and email cards are color-coded by purpose. Never paste a blue 6-digit email verification code into a green 5-character invitation field (or vice versa).",
      "网站输入框与邮件卡片均按用途分色显示。切勿将蓝色 6 位邮箱验证码填入绿色 5 位邀请码栏，反之相同。",
    ),
    codeLabels: {
      format: t("Format", "格式规则"),
      limits: t("Expiry & Attempts", "有效期与尝试次数"),
      usedFor: t("What It Authorizes", "适用用途"),
      browser: t("Browser Tip", "浏览器提示"),
    },
    codeTypes: [
      {
        id: "green",
        badge: t("GREEN · INVITATION / STAFF CODE", "绿色 · 邀请码 / 工作人员码"),
        title: t("5-Character Invitation Code", "5 位字母数字邀请码"),
        placeholder: "XXXXX",
        format: t(
          "5 alphanumeric characters (letters + digits). Mistyped O is normalized to 0 and 1 is normalized to I.",
          "5 位字母与数字组合。系统会自动将误输入的字母 O 归为数字 0，数字 1 归为字母 I。",
        ),
        ttlAndLimits: t(
          "Admission & staff-issued setup codes (Tutor admission, Crew admission, Coordinator/Admin, or staff-issued setup): 7-day lifetime, maximum 10 attempts. Onscreen self-service receipt popups (Tutee signup, Viewer signup, Alumni history claim, or Crew status check): 15-minute lifetime (capped earlier if the underlying verification deadline or invitation expires first), maximum 6 attempts.",
          "录取及工作人员签发的设置码（辅导伙伴录取、巡查成员录取、协调员/管理员或工作人员签发）：有效期 7 天，最多尝试 10 次。自助流程屏幕邀请码弹窗（学习伙伴报名、观察员注册、校友历史认领或巡查状态查询）：有效期 15 分钟（若原核验期限或邀请码到期更早，则以较早时间为准），最多尝试 6 次。",
        ),
        usedFor: t(
          "Grants a role or completes setup: admission and staff-issued codes (Tutor admission, Crew admission, Coordinator/Admin invitations, or staff-issued setup), plus onscreen backup receipt codes shown after email verification during Tutee, Viewer, Alumni, or Crew setup.",
          "用于授予角色或完成账号设置：录取及工作人员签发的代码（辅导伙伴录取、巡查成员录取、协调员/管理员邀请或工作人员签发设置），以及学习伙伴、观察员、校友或巡查设置中邮箱验证后显示的屏幕备用邀请码。",
        ),
        browserNote: t(
          "For onscreen receipt codes, continuing in the same browser skips re-verifying your email; moving the code to a different browser requires fresh mailbox verification. For admission or staff-issued codes, new users verify their email at /register-account with a blue 6-digit code.",
          "使用屏幕备用邀请码时，在同一浏览器继续可跳过重复邮箱核验；若复制到其他浏览器使用，则需重新完成邮箱验证。使用录取或工作人员签发的邀请码时，新用户在 /register-account 通过蓝色 6 位验证码完成邮箱核验。",
        ),
      },
      {
        id: "blue",
        badge: t("BLUE · EMAIL VERIFICATION CODE", "蓝色 · 邮箱验证码"),
        title: t("6-Digit Email Verification Code", "6 位数字邮箱验证码"),
        placeholder: "XXXXXX",
        format: t(
          "6 numeric digits only (000000-999999). Leading zeros matter — always enter all 6 digits exactly as shown.",
          "纯 6 位数字（000000-999999）。开头的 0 不可省略 — 请完整输入邮件显示的全部 6 位数字。",
        ),
        ttlAndLimits: t(
          "Short-lived single-use mailbox proof. Request a new code if expired; older codes stop working once replaced.",
          "短时有效的单次邮箱凭证。过期后请重新获取；新验证码发出后旧码自动失效。",
        ),
        usedFor: t(
          "Proves mailbox ownership during public signup, adding associated emails, sign-in Email 2FA, and password-change step-up verification.",
          "用于证明邮箱归属：公开报名核验、添加关联邮箱、登录邮箱双重验证及修改密码时的二次核验。",
        ),
        browserNote: t(
          "Always delivered to the mailbox being verified — or strictly to your primary email for sign-in 2FA, username recovery, and password step-up.",
          "始终发送至当前正在验证的邮箱；登录双重验证、找回用户名及修改密码二次核验一律只发往主邮箱。",
        ),
      },
    ],
    blocks: [
      {
        heading: t(
          "First-Login Complete Required Information (Required Before Entering)",
          "首次登录补全必填信息（完成前无法进入工作区）",
        ),
        summary: t(
          "When you sign in to a newly created or incomplete account, the website opens a non-dismissible Complete Required Information prompt until every required field is saved:",
          "首次登录新账号或必填信息不完整时，系统会弹出不可关闭的「补全必填信息」窗口，直到保存全部必填项后才可进入工作区：",
        ),
        bullets: [
          t(
            "Username: 1-64 lowercase ASCII letters and digits (a-z, 0-9). Required for all accounts except Viewers (who sign in with email only).",
            "用户名：1-64 位小写英文字母与数字（a-z、0-9）。除仅用邮箱登录的观察员外，所有账号均须设置。",
          ),
          t(
            "Visible Name Fields: Fill every required name field (First Name, Last Name, Preferred Name, Name in Another Language). Fields requiring Latin letters allow accented letters such as José, Zoë, and Chloé, plus spaces, apostrophes, and hyphens.",
            "可见姓名字段：填写学校要求显示的姓名栏位（名、姓、常用名、其他语言姓名）。要求拉丁字母的栏位允许重音字母以及空格、撇号和连字符。",
          ),
          t(
            "Academic Status Confirmation: Choose School Grade (1–12) (and select your current grade), Graduated, or Not Applicable. Grades NEVER auto-advance across school years — update your grade yourself when a new year begins.",
            "学业状态确认：选择「学校年级（1–12 年级）」（并选择当前年级）、「已毕业」或「不适用」。系统不会在新学年自动升级你的年级，请自行更新。",
          ),
          t(
            "Active Tutors (Extra Requirement): Active tutors must ALSO select at least 1 weekday time slot and choose Preferred Weekly Sessions (0-4) before continuing.",
            "活跃辅导伙伴（额外必填项）：活跃辅导伙伴还须至少选择 1 个工作日可用时段，并设置期望每周课次（0-4 节），完成后方可继续进入工作台。",
          ),
        ],
      },
      {
        heading: t(
          "Security, Passwords, Email 2FA & Associated Emails",
          "安全设置、密码规则、邮箱双重验证与关联邮箱",
        ),
        summary: t(
          "Manage your credentials and mailbox preferences anytime under Account menu → Account Settings (/my-account).",
          "随时可通过「账号菜单 → 账号设置」（/my-account）管理你的密码、安全验证与邮箱偏好。",
        ),
        bullets: [
          t(
            "Password Length & Session Sign-Out: 8-200 characters on initial account setup; 8-1,024 characters on password change or reset. Changing or resetting your password immediately signs out ALL active sessions across every device.",
            "密码长度与全端下线：初次设置密码为 8-200 位字符；修改或重置密码支持 8-1,024 位字符。修改或重置密码会立即登出你在所有设备上的全部活跃会话。",
          ),
          t(
            "Email 2FA (Blue 6-Digit Code): Opt-in for everyday sign-in protection, and always required as a step-up check when changing your password.",
            "邮箱双重验证（蓝色 6 位数字码）：日常登录可自主开启；修改密码时始终强制要求邮箱二次核验。",
          ),
          t(
            "Associated Emails (1 Primary + Up to 5 Secondary): Attach school and personal mailboxes so applications and invitations match one account. Username recovery, sign-in 2FA, and password step-up codes ALWAYS go to your Primary Email only.",
            "关联邮箱（1 个主邮箱 + 最多 5 个备用邮箱）：可同时绑定学校与个人邮箱以便自动匹配申请与邀请。找回用户名、登录双重验证与密码二次核验一律只发往主邮箱。",
          ),
          t(
            "Notification Preferences & Email Language: Choose English or Chinese (中文) for system emails independently of your website interface language.",
            "通知偏好与邮件语言：可独立于网页界面语言，单独选择系统邮件使用英文（English）或中文。",
          ),
        ],
        callout: {
          tone: "amber",
          title: t("Keep Your Primary Email Reachable", "务必保持主邮箱可正常收信"),
          body: t(
            "If you graduate or lose access to a school mailbox, add a working secondary email first, verify it, and promote it to Primary Email before the old mailbox closes.",
            "若即将毕业或学校邮箱即将停用，请先添加并验证一个可长期使用的备用邮箱，并将其设为主邮箱，避免日后无法接收双重验证或密码核验邮件。",
          ),
        },
      },
    ],
  },
  section2: {
    id: "tutor-deep-dive",
    kicker: t("SECTION 02 · SPECIAL FOCUS FOR TUTORS", "第 02 节 · 辅导伙伴重点指南"),
    title: t("Tutor Account Setup, Onboarding & Daily Conventions", "辅导伙伴账号设置、上手与日常规范"),
    intro: t(
      "Tutors have the richest workflow in SHBS Peer Tutoring. This section walks through every step from application and interview to weekly pairing groups, reschedules, holidays, attendance flags, and exact service hour calculations.",
      "辅导伙伴是 SHBS 同伴辅导中工作流最完整的角色。本节完整说明从提交申请、参加面试到日常排课、合并分组、改期与假期暂停、考勤标记及服务时数计算的每一项规则。",
    ),
    onboardingHeading: t(
      "End-to-End Tutor Setup Flow (Application to First Session)",
      "辅导伙伴端到端设置流程（从申请到首次辅导）",
    ),
    onboardingIntro: t(
      "Follow these six stages in order. If you already have a verified account (for example, as a former Tutee or Crew member), apply while signed in at Step 1 so tutor access activates automatically upon approval (or, if you received a code, sign in and redeem via Account Settings → Add Access with an Invitation at Step 4 instead of registering a second login).",
      "请依次完成以下六个阶段。若你已有经验证的账号（例如曾任学习伙伴或巡查成员），建议在第 1 步登录后直接申请，获批时将自动开通辅导伙伴权限（若收到了邀请码，请在第 4 步直接登录并通过「账号设置 → 使用邀请码添加权限」激活，切勿重复注册）。",
    ),
    onboardingSteps: [
      {
        step: "01",
        title: t("Apply at /tutor-signup", "在 /tutor-signup 提交辅导伙伴申请"),
        detail: t(
          "Enter your name and email (or apply while signed in with your existing account), select up to 3 subjects, answer the qualification questions for each subject, and agree to the Tutor Policy to submit directly. For new or accountless applicants, mailbox verification happens later at /register-account after interview approval.",
          "填写姓名与邮箱（或登录已有账号直接申请），最多选择 3 门学科并填写各科资质说明，同意辅导伙伴政策后即可直接提交。对于新申请人或尚无账号者，邮箱核验将在面试通过后于 /register-account 完成。",
        ),
        figureId: "apply-tutor-step-1",
      },
      {
        step: "02",
        title: t("Attend Your Panel Interview", "参加面试小组面试"),
        detail: t(
          "An interview panel of 3-8 active tutors — including an Admin or Head chair — reviews your subject knowledge and tutoring readiness.",
          "由 3-8 名活跃辅导伙伴（其中 1 名管理员或负责人担任面试组长）组成面试小组，共同评定你的学科能力与辅导准备情况。",
        ),
      },
      {
        step: "03",
        title: t("Chair Approval Issues Your Green Code (or Activates Directly)", "面试组长批准后签发绿色邀请码（或自动开通）"),
        detail: t(
          "When the interview chair approves your application, the system automatically emails an email-bound 5-character green code (XXXXX) for new accounts — or adds tutor access automatically to your verified existing account with no code required (skip Step 04 and go straight to Step 05/06).",
          "面试组长批准申请后，系统会自动向新账号邮箱发送绑定该邮箱的绿色 5 位邀请码（XXXXX）；若你使用已验证的现有账号申请，系统会自动为该账号开通辅导伙伴权限，无需邀请码（可直接跳过第 04 步，进入第 05/06 步）。",
        ),
      },
      {
        step: "04",
        title: t("Register at /register-account (or Add Access)", "在 /register-account 完成注册（或使用邀请码添加权限）"),
        detail: t(
          "New users open /register-account and enter the green 5-character code within 7 days (max 10 attempts), then verify their email with a blue 6-digit code and set a password. Existing account holders sign in and enter the code under Account Settings → Add Access with an Invitation (/my-account#account-access).",
          "新用户请在 7 天内打开 /register-account 输入绿色 5 位邀请码（最多尝试 10 次），随后通过蓝色 6 位邮箱验证码完成核验并设置密码。已有账号者请先登录，并在「账号设置 → 使用邀请码添加权限」（/my-account#account-access）中兑换。",
        ),
        figureId: "accept-invitation-step-1",
      },
      {
        step: "05",
        title: t("Complete Required Information", "首次登录补全必填信息"),
        detail: t(
          "Choose your username, confirm your visible name and academic status, select at least 1 weekday time slot, and set Preferred Weekly Sessions (0-4; default is 1 for new tutors).",
          "设置用户名并确认姓名与学业状态，同时至少勾选 1 个工作日可用时段并设置期望每周课次（0-4 节，新辅导伙伴默认为 1 节）。",
        ),
      },
      {
        step: "06",
        title: t("Accept the Published Tutor Policy & Open /dashboard", "阅读并签署辅导伙伴政策，进入 /dashboard"),
        detail: t(
          "Scroll to the bottom of the published Tutor Policy and complete the 5-second timed confirmation. Once accepted, your Tutor Dashboard (/dashboard) unlocks with Schedule, Pairings, Interviews (shown before Preferences for chairs and assigned panelists), Preferences, and History & Hours. Private messages live separately in the top bar at /messages.",
          "将已发布的辅导伙伴政策滚动至底部，并完成 5 秒倒计时确认。签署后即解锁辅导伙伴工作台（/dashboard），包含日程、配对、面试（对面试组长与已分配评审显示在「偏好设置」之前）、偏好设置以及历史与服务时数。站内私信位于顶部导航栏的 /messages。",
        ),
        figureId: "start-tutoring-step-1",
      },
    ],
    controlsHeading: t(
      "The Three Separate Tutor Controls (Do Not Confuse Them)",
      "辅导伙伴的三项独立控制项（切勿混淆）",
    ),
    controlsIntro: t(
      "Tutor eligibility, approved subjects, and current willingness are three completely independent settings. Changing one never silently changes the other two.",
      "辅导伙伴的活跃状态、已批学科资质与当前辅导意愿是三项完全独立的设置。修改其中任何一项都不会自动改动另外两项。",
    ),
    controls: [
      {
        number: "1",
        title: t("Activation / Membership Status", "活跃状态 / 成员资格"),
        tag: t("Active · Pending · Opted Out", "参与中 · 待激活 · 已退出"),
        summary: t(
          "Controls whether you are currently participating in the tutoring roster this semester.",
          "决定你本学期是否处于可被排课的活跃辅导伙伴名单中。",
        ),
        bullets: [
          t(
            "Semester Boundary (Pending): At the start of a new semester, continuing tutors move to Pending and must explicitly choose Available or Opt Out before receiving new assignments.",
            "学期切换（待激活）：新学期开始时，留任辅导伙伴会进入「待激活」状态，须主动选择「可参与」或「退出」后才会继续接收新配对。",
          ),
          t(
            "Mid-Period Opt-Out (Default 7-Day Cooldown): Requesting an opt-out mid-semester starts a waiting period (default 7 days, configurable in Program Settings) before staff can approve it — your active participation continues during that wait.",
            "学期中申请退出（默认 7 天冷却期）：学期中提交退出申请后，须经过等待期（默认 7 天，可在项目设置中配置）工作人员才可批准；等待期间你的现有辅导职责仍正常继续。",
          ),
          t(
            "Reentry (No Cooldown Wait) & Auto-Graduation: Returning from Opted Out has no cooldown wait. Graduating seniors auto-graduate at the Q4 / school-year boundary.",
            "重新加入（无冷却等待）与自动毕业：从「已退出」申请重新加入无需冷却等待。毕业年级在第四季度/学年交界时自动转为「已毕业」。",
          ),
        ],
      },
      {
        number: "2",
        title: t("Approved Qualifications", "已批准学科资质"),
        tag: t("PERMANENT CREDENTIAL", "正式资质记录"),
        summary: t(
          "Records which subjects and course levels you are officially certified to tutor.",
          "记录你经正式评定获准辅导的学科及对应课程级别。",
        ),
        bullets: [
          t(
            "How Granted: Awarded at admission or later via Preferences → Request qualification.",
            "获取方式：在入队面试录取时授予，或后续通过「偏好设置 → 申请学科资质」新增。",
          ),
          t(
            "Higher-Level Inheritance: Approving a higher level in a course group automatically inherits all lower offered levels in that same course group.",
            "高阶自动继承低阶：同一课程组内获批更高级别后，会自动继承该课程组内所有更低可选级别。",
          ),
          t(
            "Approval vs. Rejection Rule: An Admin or Head may approve a qualification request without an interview, but rejecting a request ALWAYS requires an interview first.",
            "审批与驳回规则：管理员或负责人可直接免面试批准资质申请，但驳回申请前必须经过正式面试。",
          ),
        ],
      },
      {
        number: "3",
        title: t("Subject Willingness", "学科辅导意愿"),
        tag: t("INSTANT TOGGLE", "即时生效开关"),
        summary: t(
          "Tells coordinators which of your qualified subjects you currently want to take on.",
          "用于向协调员说明在你已具备资质的学科中，目前愿意接手哪些科目。",
        ),
        bullets: [
          t(
            "Three Distinct States: Willing to Tutor, Unwilling to Tutor, or Not recorded (unknown is never treated as Unwilling).",
            "三种独立状态：愿意辅导、不愿辅导、未记录（未记录不会自动视为不愿辅导）。",
          ),
          t(
            "Saves Immediately: Toggling willingness saves right away with no staff approval step.",
            "即时保存生效：切换意愿后立即保存，无需等待工作人员审批。",
          ),
          t(
            "Zero Side Effects on Credentials or Pairings: Toggling willingness NEVER grants or revokes qualifications, NEVER changes your timetable, and NEVER cancels existing pairings.",
            "不影响资质与现有配对：切换意愿绝不会授予或撤销学科资质，也不会修改可用时段或自动取消已有配对。",
          ),
        ],
      },
    ],
    controlsCallout: {
      title: t("Quick Mental Check", "简要自查要点"),
      body: t(
        "Status = Are you active this semester?  Qualifications = What are you certified to teach?  Willingness = What do you feel like teaching right now?  Only an explicit withdrawal/removal or staff reassignment ends an existing pairing.",
        "状态 = 本学期是否活跃；资质 = 正式获批能教哪些课；意愿 = 现在想接哪些课。只有经正式退出、移除或工作人员重新分配，才会结束已有配对。",
      ),
    },
    controlsFigureId: "tutor-subject-qualifications-step-1",
    dailyBlocks: [
      {
        heading: t(
          "Availability, Preferred Weekly Sessions & Pairing Groups",
          "可用时段、期望每周课次与配对分组",
        ),
        bullets: [
          t(
            "Preferred Weekly Sessions (0-4, default 1): Advisory workload guidance for coordinators ONLY — reaching or lowering this number NEVER automatically cancels or drops your existing pairings.",
            "期望每周课次（0-4 节，新成员默认 1 节）：仅供协调员分配时参考 — 达到或调低此数值绝不会自动取消已有配对。",
          ),
          t(
            "Pairing Slot Ranking: When choosing a weekly slot for a pairing, slots are ranked as Both Available → Other Time Slots → Unavailable. Back-to-back tutoring sessions are permitted.",
            "每周时段优先级排序：选择常规辅导时段时按「双方均可用 → 其他时段 → 不可用时段」排序；允许连续安排相邻两节辅导课。",
          ),
          t(
            "Combining & Splitting Groups (Complete Student-by-Subject Coverage): You may combine 2-6 populated assignments into one group ONLY when every student in the group is already assigned to every selected subject. A combined group counts as 1 workload block, shares 1 weekly slot and 1 room, and counts shared lesson duration and distinct present students once.",
            "合并与拆分分组（完整全员覆盖规则）：仅当分组内每位学习伙伴都已分配至所选全部学科时，才可将 2-6 条已有配对合并为一个分组。合并组仅计 1 个工作量块、共用 1 个时段与 1 间教室，考勤时长与出勤学生人数均按去重后计算一次。",
          ),
          t(
            "Needs Repair State: If an assignment changes and breaks complete student-by-subject coverage, the combined group enters Needs repair — blocking scheduling and combined attendance until repaired or split.",
            "「需要修复」状态：若个别配对变动使其不再满足完整的「学生 x 学科」覆盖关系，合并组会进入需要修复状态，修复或拆分前将暂停排课与合并考勤提交。",
          ),
        ],
        figureId: "tutor-availability-step-1",
      },
      {
        heading: t(
          "Dated Sessions, Reschedules, Extra Sessions & Holidays/Pauses",
          "单次课程安排、改期、加课与假期暂停",
        ),
        bullets: [
          t(
            "Standard Lesson Length & Messages: Planned regular lessons are 45 minutes. Private messages help you coordinate dates, but messages NEVER mutate your pairings or scheduled dates automatically — always use the schedule action buttons.",
            "标准课时与私信边界：常规课程计划时长为 45 分钟。站内私信仅用于联系协调，绝不会自动修改配对或课表日期 — 请务必通过课表操作按钮提交变更。",
          ),
          t(
            "Auto-Accept Response Window (Default 24 Hours): For ordinary reschedule or extra-session proposals, the response window (default 24 hours, configurable in Program Settings) starts after mail acceptance. Any proposal sent less than that response window before the session start requires explicit agreement (no silent auto-accept).",
            "自动确认回复窗口（默认 24 小时）：普通改期或加课提议在邮件送达接收后开始计算回复窗口（默认 24 小时，可在项目设置中配置）；距开课不足该回复窗口的提议必须获得对方明确同意，不会静默自动确认。",
          ),
          t(
            "Pause Regular Tutoring (Holidays / Exams): When staff activate Pause regular tutoring, future regular lessons in that window are cancelled and pending auto-accept timers are cleared. Holding a session on a paused date requires Arrange exception with explicit affirmative agreement from everyone involved (no silence auto-accept).",
            "暂停常规辅导（假期或考试周）：工作人员启用「暂停常规辅导」后，暂停期内的未来常规课程会被取消，待定的自动确认倒计时也会清空。若需在暂停日期上课，须通过「安排例外课程」并获得所有参与方明确同意（不适用静默自动确认）。",
          ),
        ],
        figureId: "tutor-pairing-time-step-1",
      },
      {
        heading: t(
          "Attendance Submission Window & Pre-Submission Review Warnings",
          "考勤提交窗口与提交前审核警告",
        ),
        bullets: [
          t(
            "Opening Time & Expectation: Attendance opens at 00:00 on the planned lesson date in the program timezone. The organizational expectation is to log attendance within 24 hours (there is no automatic late penalty).",
            "开放时间与提交预期：考勤于计划上课当日项目时区 00:00 开放提交。项目要求在 24 小时内完成记录（系统不设自动迟交扣分）。",
          ),
          t(
            "Pre-Submission Review Warnings & Pending Attendance Flags: Eight conditions trigger a review warning — (1) dated session schedule changed while recording, (2) underlying pairing roster or weekly schedule changed, (3) submitted date or pairing differed from the dated session, (4) combined pairing group needed repair, (5) selected room no longer existed (saved without a room), (6) overlaps another saved attendance block for the tutor, (7) unusually long session duration over 135 minutes (3× regular time), or (8) submitted tutee list differed from the current active roster. On any held submission of at least 5 minutes—or a non-held 00:00–00:00 record (such as an unexcused no-show) with non-time warnings—triggering a review warning creates a pending Attendance Flag that temporarily holds service hours at 0 until staff dismiss or resolve it. Held sessions shorter than 5 minutes do not trigger review warnings.",
            "提交前审核警告与待处理考勤标记：八类情况会触发审核警告——（1）记录期间该次辅导安排发生变化，（2）对应配对名单或每周安排已变更，（3）提交的日期或配对与计划辅导不一致，（4）组合配对存在待修复问题，（5）所选教室已不存在（已按未填教室保存），（6）与该辅导伙伴同日另一条已保存出勤时段重叠，（7）辅导时长异常偏长（超过 135 分钟，即 3 节常规课时长），或（8）提交的学习伙伴名单与当前在册名单不一致。对于时长至少 5 分钟的实际授课（或命中非时间类警告的 00:00–00:00 未实际授课记录，例如学习伙伴无故缺席），触发警告会生成待处理的考勤标记并将该次服务时数暂计为 0，等待工作人员核查。时长不足 5 分钟的实际授课不会触发审核警告。",
          ),
          t(
            "Automatic Restoration on Dismissal: When staff review and dismiss a pending Attendance Flag, your computed service hours restore automatically — you do not need to re-submit.",
            "撤销标记后自动恢复时数：工作人员核查并解除待处理的考勤标记后，系统会自动恢复计算出的服务时数，无需重新提交考勤。",
          ),
        ],
        figureId: "record-attendance-step-1",
      },
      {
        heading: t(
          "Interview Panels & the Unified Interviews Tab",
          "面试评审与统一「面试」页签",
        ),
        bullets: [
          t(
            "Where to Find Assigned Interviews: Admin/Head chairs and active tutors with any assigned interview see the Interviews tab (/dashboard#chair-interviews) in 3rd position before Preferences, showing active interviews, inline voting, manual Refresh, and collapsed Completed interviews history. Clicking Open interviews under Needs Attention jumps straight there.",
            "查看已分配面试：管理员或负责人面试组长以及有已分配面试的活跃辅导伙伴，会在「偏好设置」之前看到第 3 个「面试」页签（/dashboard#chair-interviews），集中显示待处理面试、行内投票、手动刷新以及折叠的「已结束面试」历史。在「待处理事项」中点击「未完成面试」也会直接跳转至此。",
          ),
          t(
            "Schedule → My Agenda vs. Interviews Tab: Once a chair sets a date, that interview also appears in Schedule → My Agenda with View interview and own vote (and Open chair workspace for chairs). Unscheduled interviews and full interview history live in the Interviews tab.",
            "日程与面试页签分工：组长排定日期后，对应面试也会显示在「日程 → 我的日程」中（提供「查看面试并投票」，组长另见「打开面试组长工作区」）。未排期面试与完整历史记录则统一在「面试」页签查看。",
          ),
          t(
            "Panel Voting & Chair Duties: Every assigned panelist — including the chair — must cast an Accept or Reject vote before a final decision. Chairs set times via Set Time and confirm initial approvals via Chair Decision → Approve → Approve & award hours (bundling completion time, duration, attending panelists, and subject qualifications); additional-qualification interview decisions link to /admin/applications.",
            "评审投票与组长职责：包括组长在内的每位评审成员均须投出「通过」或「拒绝」票后，方可作出最终决定。组长使用「设置时间」排期，并在「组长决定」下点击「批准」后通过「批准并计入时数」确认初次申请录取（同时记录完成时间、时长、出席人员与科目资格）；加科或升级资格面试的决定则链接至 /admin/applications 完成。",
          ),
        ],
        figureId: "tutor-interviews-step-1",
      },
    ],
    hoursSection: {
      heading: t(
        "Exact Service Hours Formula & Separate Hour Buckets",
        "精确服务时数公式与独立时数分类",
      ),
      intro: t(
        "Tutoring credit is calculated transparently from your recorded session duration and the count of distinct Present tutees. Non-tutoring work is tracked in its own bucket so reports stay accurate.",
        "辅导服务时数根据记录时长与去重后的实际出席学习伙伴人数清晰计算。其他志愿工作分别计入独立分类，互不混淆。",
      ),
      formulaLabel: t("TUTORING SERVICE HOURS FORMULA", "辅导服务时数计算公式"),
      formula: t(
        "Service Hours  =  Program-Rounded Duration  x  (1 + Distinct Present Tutees)",
        "辅导服务时数  =  项目取整后课时  x  (1 + 去重后出席学习伙伴人数)",
      ),
      roundingRule: t(
        "Duration Rounding Rule (0.5 h steps, hour-remainder rule): Check the leftover minutes past each full 60-minute hour. If those leftover minutes are 10 minutes or fewer (for example 10 min or 70 min), round total hours down to a 0.5 h step; if more than 10 minutes (for example 35 min, 45 min, or 75 min), round total hours up to the next 0.5 h step. (If all tutees are excused absent or the tutor is absent, service hours = 0 h.)",
        "时长取整规则（按 0.5 小时递增，按整小时余数判断）：查看超出整 60 分钟的剩余分钟数。若剩余分钟数不超过 10 分钟（如 10 分钟、70 分钟），总时长向下取整至 0.5 小时步长；若超过 10 分钟（如 35 分钟、45 分钟、75 分钟），总时长向上取整至下一个 0.5 小时步长。（若所有学习伙伴均已请假，或辅导伙伴本人缺席，则本次计 0 小时。）",
      ),
      tableHeaders: {
        scenario: t("Session Scenario", "课程情况"),
        duration: t("Recorded", "记录时长"),
        presentTutees: t("Present", "出勤人数"),
        roundedDuration: t("Rounded", "取整课时"),
        serviceHours: t("Credit", "计入时数"),
        reason: t("How It Works", "计算说明"),
      },
      examples: [
        {
          scenario: t("Very short check-in", "超短签到"),
          duration: t("10 min", "10 分钟"),
          presentTutees: t("1 present", "1 人出勤"),
          roundedDuration: t("0.0 h", "0.0 h"),
          serviceHours: t("0.0 h", "0.0 h"),
          reason: t("10 leftover min (10 or fewer) rounds down to 0 h.", "余数 10 分钟不超过 10 分钟，向下取整为 0 h。"),
        },
        {
          scenario: t("Standard 1-on-1 lesson", "标准一对一课程"),
          duration: t("45 min", "45 分钟"),
          presentTutees: t("1 present", "1 人出勤"),
          roundedDuration: t("1.0 h", "1.0 h"),
          serviceHours: t("2.0 h", "2.0 h"),
          reason: t("45 min → 1.0 h (45 leftover min exceeds 10); 1.0 x (1 + 1).", "45 分钟小时余数 45 超过 10，向上取整为 1.0 h；1.0 x (1 + 1)。"),
        },
        {
          scenario: t("Combined group (2 present)", "合并小组（2 人出勤）"),
          duration: t("45 min", "45 分钟"),
          presentTutees: t("2 distinct", "2 人去重"),
          roundedDuration: t("1.0 h", "1.0 h"),
          serviceHours: t("3.0 h", "3.0 h"),
          reason: t("1.0 h x (1 + 2 distinct Present tutees).", "1.0 h x (1 + 2 位去重出席学习伙伴)。"),
        },
        {
          scenario: t("Extended 1-on-1 lesson", "加长一对一课程"),
          duration: t("75 min", "75 分钟"),
          presentTutees: t("1 present", "1 人出勤"),
          roundedDuration: t("1.5 h", "1.5 h"),
          serviceHours: t("3.0 h", "3.0 h"),
          reason: t("75 min → 1.5 h (15 leftover min exceeds 10); 1.5 x (1 + 1).", "75 分钟小时余数 15 超过 10，向上取整为 1.5 h；1.5 x (1 + 1)。"),
        },
        {
          scenario: t("Tutee unexcused absent", "学习伙伴无故缺席"),
          duration: t("00:00–00:00 (45 min planned)", "00:00–00:00（计划 45 分钟）"),
          presentTutees: t("0 (unexcused absent)", "0（无故缺席）"),
          roundedDuration: t("1.0 h", "1.0 h"),
          serviceHours: t("1.0 h", "1.0 h"),
          reason: t(
            "Tutor showed up: stored as 00:00–00:00 without colliding with other sessions; 1x baseline from planned duration = 1.0 x (1 + 0).",
            "辅导伙伴按时出席：时间记为 00:00–00:00 避免冲突，按计划时长计 1x 基础服务时数 1.0 x (1 + 0)。",
          ),
        },
        {
          scenario: t("All excused / tutor absent", "全员请假或辅导伙伴缺席"),
          duration: t("00:00–00:00", "00:00–00:00"),
          presentTutees: t("0 (excused / tutor absent)", "0（请假/缺席）"),
          roundedDuration: t("—", "—"),
          serviceHours: t("0.0 h", "0.0 h"),
          reason: t(
            "No actual session occurred: stored as 00:00–00:00 with 0 h credit.",
            "未实际开展辅导：时间记为 00:00–00:00，计 0 h。",
          ),
        },
      ],
      bucketsHeading: t("Separate Hour Buckets & School Reports", "其他独立时数分类与学校月报"),
      buckets: [
        {
          title: t("Interview Hours", "面试服务时数"),
          rule: t(
            "Calculated as actual minutes / 60 for recorded attending panelists on completed interviews (scheduling or voting alone earns 0 h; recorded by the chair on approval or by staff in Interview Records).",
            "按已完成面试中实际记录出席的评审分钟数除以 60 计算（仅排期或投票计 0 小时；由组长批准时记录，或由工作人员在「面试记录」中补录）。",
          ),
        },
        {
          title: t("Crew Patrol Hours", "巡查服务时数"),
          rule: t(
            "0.5 h per eligible patrol sweep with a 20-minute cooldown between sweeps. Displayed separately — NEVER mixed into your tutoring total.",
            "每次符合条件的巡查计 0.5 小时，两次巡查之间有 20 分钟冷却。单独展示，永不混入辅导总时数。",
          ),
        },
        {
          title: t("Tutor Meetings", "辅导伙伴例会"),
          rule: t(
            "Excuse cutoff defaults to 45 minutes before the meeting starts (configurable in Program Settings). The first 3 unexcused meeting absences per semester carry no deduction; each additional unexcused absence deducts 0.25 h.",
            "请假截止时间默认为例会开始前 45 分钟（可在项目设置中配置）。每学期前 3 次无故缺席不扣时数，自第 4 次起每次扣除 0.25 小时。",
          ),
        },
        {
          title: t("School Month Reports", "学校月度服务时数报告"),
          rule: t(
            "Reported in 0.1 h steps. Any fractional remainder below 0.1 h carries forward into the next reporting period rather than being lost.",
            "按 0.1 小时为单位上报学校；不足 0.1 小时的尾数会自动结转至下一个统计周期，不会丢失。",
          ),
        },
      ],
    },
  },
  section3: {
    id: "other-roles",
    kicker: t("SECTION 03 · EVERY OTHER ROLE", "第 03 节 · 其他角色设置说明"),
    title: t("Account Setup Walkthroughs for Every Other Role", "其他所有角色的账号设置说明"),
    intro: t(
      "Use the card matching your role below. Every role except Viewer shares the standard username, password, 2FA, and associated-email rules from Section 01.",
      "请查看与你身份对应的说明卡片。除观察员外，所有角色均遵循第 01 节中的通用用户名、密码、双重验证与关联邮箱规则。",
    ),
    roles: [
      {
        role: t("Tutee", "学习伙伴"),
        route: t(
          "/tutee-signup (legacy /signup)",
          "/tutee-signup（旧路径 /signup）",
        ),
        summary: t(
          "Students requesting peer tutoring in one or more subjects.",
          "申请一门或多门学科同伴辅导的学生。",
        ),
        steps: [
          t(
            "Check the recruitment window preview on /tutee-signup. When requesting two or more subjects, select at least as many available time slots as requested subjects. Your queue priority is recorded on your first saved submission.",
            "在 /tutee-signup 查看招募开放窗口预览。申请两门及以上科目时，请至少选择与科目数量相同的可用时间段。你的排队优先级在首次保存提交时即被记录。",
          ),
          t(
            "Signed-out visitors verify their email with the blue 6-digit code and complete registration. Verified signed-in accounts see their name and email prefilled read only, can reuse saved account availability or choose different times, and confirm immediately via Submit tutoring request with no email code or /register-account step (signed-in Viewers are notified that submitting switches them to tutee participation). Once your first tutor assignment is created, the verification deadline (default 7 days, configurable in Program Settings) begins — once started, resends or replacement codes NEVER extend that deadline.",
            "未登录访客使用蓝色 6 位邮箱验证码完成验证并注册。已完成验证的已登录账号会以只读方式预填姓名与邮箱，可直接使用账号已保存的可用时间或重新选择时间，点击「提交辅导申请」即可立即确认，无需邮箱验证码或 /register-account 确认步骤（已登录观察员会看到提示，说明提交后将切换为学习伙伴参与权限）。首次分配辅导伙伴后即开启核验期限（默认 7 天，可在项目设置中配置）— 开始计时后，重发或补发验证码均不会延长该期限。",
          ),
          t(
            "At quarter boundaries, watch for the 1-hour quarter continuation window to confirm continuing pairings.",
            "在季度交替时，请留意 1 小时季度续课确认窗口以保留现有配对。",
          ),
          t(
            "Self-service session absence excuses: from Schedule (/student?view=schedule), tutees can excuse an upcoming dated session before attendance is recorded. Submitting on or before the advance cutoff (default: 1 calendar day before the session by 22:00 in the program timezone, configurable in Program Settings) marks the absence excused automatically without tutor approval; late excuses submitted after the cutoff wait for tutor review.",
            "自助辅导请假：在「日程」（/student?view=schedule）中，学习伙伴可在考勤记录前为即将到来的单次辅导请假。在提前截止时间之前提交（默认：项目时区下上课前 1 个自然日 22:00 前，可在项目设置中配置）会自动生效且无需辅导伙伴审批；超过截止时间提交的请假则等待辅导伙伴审核。",
          ),
          t(
            "Dropping a single subject starts a cooldown (default 14 days, configurable in Program Settings) before re-requesting that subject. Disciplinary cards: an unexcused absence issues an automatic red card, and reaching every configured multiple of effective excused absences (default 3, configurable in Program Settings; set 0 to disable) also automatically issues 1 valid red card (cancelling an excuse before the session starts or attending the session reconciles any excess automatic excuse red card). Every 3 yellow cards equal 1 effective red card; 2 effective red cards deactivate enrollment. Signed-in tutees can appeal a card within the appeal window (default 5 school days, configurable in Program Settings) inside Support (/student?view=support) under My Disciplinary Cards → Appeal This Card (private email appeal links are only for flagged signup or application invalidity appeals — /tutee-signup/appeal or /student?view=requests for current tutee signups, and 90-day /request-appeal links for tutor applications and legacy tutee signups).",
            "单科退出后有冷却期（默认 14 天，可在项目设置中配置），期满后方可重新申请该科目。纪律卡规则：无故缺席自动记 1 张红牌，总计有效请假每达到配置次数（默认每 3 次，可在项目设置中配置；设为 0 则关闭）也会自动记 1 张有效红牌（开课前取消请假或实际出席会相应撤回多余的自动请假红牌）。每 3 张黄牌折合 1 张有效红牌；达到 2 张有效红牌将停用辅导资格。已登录的学习伙伴可在申诉期内（默认 5 个上学日，可在项目设置中配置）前往「支持」（/student?view=support），在「我的纪律记录」中点击「对该纪律记录提出申诉」（邮件私密申诉链接仅用于被标记无效的报名或申请申诉 — 当前学习伙伴报名使用 /tutee-signup/appeal 或 /student?view=requests，辅导伙伴申请与旧版学习伙伴报名使用 90 天有效的 /request-appeal 链接）。",
          ),
        ],
        watchOut: t(
          "Never wait until the last day to verify after assignment — the verification deadline (default 7 days, configurable in Program Settings) runs from the original assignment time and is not extended by resending codes.",
          "分配后切勿等到最后一天才核验 — 核验期限（默认 7 天，可在项目设置中配置）自首次分配时刻起算，重发验证码不会顺延。",
        ),
      },
      {
        role: t("Crew", "巡查成员"),
        route: t(
          "/crew-signup → /register-account → /patrol",
          "/crew-signup → /register-account → /patrol",
        ),
        summary: t(
          "Room-patrol volunteers who check active tutoring sessions across campus.",
          "负责巡查校内各辅导教室上课情况的巡查队志愿成员。",
        ),
        steps: [
          t(
            "Submit the Crew application at /crew-signup while Crew recruitment is open. Guests verify a blue 6-digit email code; verified signed-in accounts submit directly with prefilled read-only identity (and see a role-switch notice if currently a Viewer).",
            "在巡查队招募开放期间，通过 /crew-signup 提交申请。访客需通过蓝色 6 位邮箱验证码核验；已完成验证的已登录账号会以只读方式预填身份信息并直接提交（当前为观察员时会显示身份切换提示）。",
          ),
          t(
            "After staff review, signed-out applicants use the status check tab with a fresh email code to claim their 5-character green invitation code. Verified signed-in accounts see live status directly on /crew-signup and click Activate Crew access once approved to open the pre-verified receipt (opted-out Crew members request reentry from /patrol instead of reapplying).",
            "工作人员审核通过后，未登录申请人通过状态查询页签与新的邮箱验证码领取绿色 5 位邀请码；已完成验证的已登录账号可在 /crew-signup 直接查看实时状态，获批后点击「启用巡查队权限」打开已预核验的邀请回执（已退出的巡查成员请在 /patrol 申请重新加入，无需重复申请）。",
          ),
          t(
            "Redeem at /register-account (new user) or Account Settings → Add Access with an Invitation (/my-account#account-access) for an existing account to unlock /patrol.",
            "新用户在 /register-account 兑换，已有账号者通过「账号设置 → 使用邀请码添加权限」（/my-account#account-access）兑换，即可解锁 /patrol 巡查工作区。",
          ),
        ],
        watchOut: t(
          "Crew hours (0.5 h per eligible sweep, 20-min cooldown) are tracked separately and never added into tutoring hours.",
          "巡查时数（每次 0.5 小时，20 分钟冷却）单独统计，不会计入辅导服务时数。",
        ),
      },
      {
        role: t("Viewer", "观察员"),
        route: t(
          "/viewer-signup → /admin (Program Overview)",
          "/viewer-signup → /admin（项目概览）",
        ),
        summary: t(
          "Read-only observers (such as faculty advisors or school liaisons) when Viewer signup is enabled.",
          "在开放观察员注册时，供教职工或学校联系人使用的只读观察账号。",
        ),
        steps: [
          t(
            "While signed out, open /viewer-signup when enabled by administration and verify your mailbox with a blue 6-digit code. Already-signed-in users see an existing-account notice with Return to workspace and Sign out to register a Viewer account.",
            "未登录时，在管理团队开放注册期间打开 /viewer-signup，并使用蓝色 6 位邮箱验证码完成核验。已登录用户会看到已有账号提示，提供「返回工作区」和「退出以注册观察员账号」。",
          ),
          t(
            "Sign in with your email address and password (Viewers do not create a username).",
            "使用邮箱与密码登录（观察员账号不设用户名）。",
          ),
          t(
            "Browse the read-only Program Overview at /admin. Editing controls and private participant actions remain disabled; signed-in Viewers who later apply on /tutee-signup, /tutor-signup, or /crew-signup switch out of Viewer automatically upon submission, acceptance, or activation.",
            "在 /admin 浏览只读「项目概览」，所有修改类操作与参与者私密操作均保持禁用；已登录的观察员若后续在 /tutee-signup、/tutor-signup 或 /crew-signup 提交申请，会在提交、获批或启用时自动从观察员身份切换。",
          ),
        ],
        watchOut: t(
          "Viewer is exclusive: an account cannot hold Viewer alongside active Tutee, Tutor, Crew, Translator, or Staff roles.",
          "观察员为独立只读身份：不可与活跃学习伙伴、辅导伙伴、巡查成员、翻译或工作人员身份同时持有。",
        ),
      },
      {
        role: t("Staff — Coordinator, Admin, and Head", "工作人员 — 协调员、管理员与负责人"),
        route: t(
          "/register-account or /my-account#account-access → /admin",
          "/register-account 或 /my-account#account-access → /admin",
        ),
        summary: t(
          "Student officers and faculty leaders running daily operations and program governance.",
          "负责日常协调运作与项目管理的学生成员及指导教职工。",
        ),
        steps: [
          t(
            "Coordinator & Admin: An existing Admin or Head generates a 5-character green staff code (7-day lifetime, max 10 attempts). Redeem at /register-account or under Account Settings → Add Access with an Invitation if you already have a participant account.",
            "协调员与管理员：由现任管理员或负责人签发绿色 5 位邀请码（有效期 7 天，最多尝试 10 次）。若你已有参与者账号，请登录后通过「账号设置 → 使用邀请码添加权限」兑换，切勿新建账号。",
          ),
          t(
            "Head Transfer: There is NO invitation code for Head. The current Head transfers leadership ONLY through the password-confirmed Make Head action on an existing Admin or Coordinator account.",
            "负责人交接：系统永不签发负责人邀请码。仅能由现任负责人对现有管理员或协调员账号执行需密码确认的「设为负责人」操作。",
          ),
        ],
        watchOut: t(
          "Holding Coordinator, Admin, or Head rank does not automatically make you a Tutor, Tutee, Crew member, or Translator. Chairing an interview panel requires both Admin/Head rank and an active linked Tutor profile (Coordinators may vote as tutor panelists but cannot chair).",
          "拥有协调员、管理员或负责人职级并不会自动授予辅导伙伴、学习伙伴、巡查或翻译身份。担任面试组长须同时具备管理员或负责人职级以及关联的活跃辅导伙伴档案（协调员可作为辅导伙伴评审成员投票，但不能担任组长）。",
        ),
      },
      {
        role: t("Translator", "翻译成员"),
        route: t("/localization", "/localization"),
        summary: t(
          "Volunteers maintaining multilingual interface copy and review overrides.",
          "负责维护多语言界面文案与审校覆盖的翻译成员。",
        ),
        steps: [
          t(
            "Ensure you already have a verified active account on the website.",
            "确保你已拥有一个通过邮箱验证的活跃网站账号。",
          ),
          t(
            "An Admin or Head assigns the Translator badge directly to your account in Users & Roles (no signup form or code required).",
            "由管理员或负责人在「用户与角色」中直接为你的账号授予翻译标记（无需填表或邀请码）。",
          ),
          t(
            "Open Translations (/localization) from the top-left workspace switcher.",
            "通过左上角工作区切换器进入「翻译」（/localization）工作区。",
          ),
        ],
        watchOut: t(
          "Translator access is an independent badge and does not grant management permissions.",
          "翻译属于独立权限标记，不会授予任何管理区权限。",
        ),
      },
      {
        role: t("History-Only Alumni Claim", "校友历史记录认领"),
        route: t("/history/claim → /history", "/history/claim → /history"),
        summary: t(
          "Former participants claiming read-only access to their archived SHBS tutoring records.",
          "往届参与者认领个人历史辅导与服务时数档案的只读入口。",
        ),
        steps: [
          t(
            "Open your private 7-day claim link from email (keep the complete URL private).",
            "打开邮件中的 7 天有效私密认领链接（请安全保管完整链接，切勿转发）。",
          ),
          t(
            "Complete /history/claim to create or link a read-only login.",
            "在 /history/claim 按提示创建或关联只读登录账号。",
          ),
          t(
            "View past sessions, roles, and hours at /history with zero current semester enrollment.",
            "在 /history 查阅往届课程、身份与服务时数，且不会产生任何当前学期报名记录。",
          ),
        ],
        watchOut: t(
          "Claim links expire after 7 days; ask staff to send a fresh link if yours has expired.",
          "认领链接有效期为 7 天；若已过期，请联系工作人员重新发送。",
        ),
      },
      {
        role: t("Existing Account — Add Access", "已有账号 — 添加权限"),
        route: t("/my-account#account-access", "/my-account#account-access"),
        summary: t(
          "The right way to add Tutor, Crew, Coordinator, or Admin access to an account you already use.",
          "为你当前已在使用的账号附加辅导伙伴、巡查或管理身份的正确入口。",
        ),
        steps: [
          t(
            "Sign in with your existing username or email and password.",
            "使用你现有的用户名或邮箱及密码登录。",
          ),
          t(
            "Open Account Settings → Add Access with an Invitation (or go directly to /my-account#account-access).",
            "打开「账号设置 → 使用邀请码添加权限」（或直接访问 /my-account#account-access）。",
          ),
          t(
            "Enter your green 5-character invitation code and confirm. Your new workspace appears in the top-left switcher immediately.",
            "输入绿色 5 位邀请码并确认。新的工作区会立即出现在左上角切换器中。",
          ),
        ],
        watchOut: t(
          "Never create a second account with another email — keep all roles and service hours unified under one login.",
          "切勿用另一个邮箱注册第二个账号 — 请将全部角色与服务时数保留在同一账号下。",
        ),
      },
    ],
  },
  section4: {
    id: "program-conventions",
    kicker: t("SECTION 04 · SHARED PROGRAM RULES", "第 04 节 · 核心项目规范"),
    title: t("Key Program Conventions & Common Misconceptions", "核心项目规范与常见误解说明"),
    intro: t(
      "Most day-to-day questions come from a handful of program design principles. Review these five conventions so participants, tutors, and staff stay aligned.",
      "绝大多数日常疑问都源于以下五项核心项目设计原则。了解这些规范有助于参与者、辅导伙伴与工作人员保持一致预期。",
    ),
    mythLabel: t("Common assumption", "常见误解"),
    realityLabel: t("How the program actually works", "项目实际运作方式"),
    conventions: [
      {
        title: t("1. Independent Memberships & Access Boundaries", "1. 独立身份与权限边界"),
        myth: t(
          "Promoting someone to Coordinator, Admin, or Head automatically gives them Tutor, Tutee, Crew, and Translator access — or a Viewer can also join as a Tutor.",
          "升级为协调员、管理员或负责人会自动拥有辅导伙伴、学习伙伴、巡查与翻译权限；或者观察员也可兼任辅导伙伴。",
        ),
        reality: t(
          "Management rank (Coordinator / Admin / Head) is completely independent of Tutor, Tutee, Crew, and Translator memberships. Viewer is mutually exclusive with active participant and staff roles.",
          "管理职级（协调员、管理员、负责人）与辅导伙伴、学习伙伴、巡查及翻译身份完全独立。观察员身份不可与活跃参与者或管理身份同时持有。",
        ),
        details: [
          t(
            "An officer who also tutors holds both a Staff rank and an active Tutor membership on the same account.",
            "同时参与辅导的学生管理成员会在同一账号上分别持有管理职级与活跃辅导伙伴资格。",
          ),
          t(
            "Staff can download participant PDF training handbooks without holding those participant memberships themselves.",
            "工作人员可直接下载各参与者培训 PDF 手册，无需本人拥有对应参与者身份。",
          ),
        ],
      },
      {
        title: t("2. Application vs. Approved Roster vs. Ready Login", "2. 提交申请、获批入册与就绪登录是三个独立阶段"),
        myth: t(
          "Once an interview or application is approved, the person can immediately sign in and start receiving attendance records.",
          "只要申请或面试获批，申请人就能立刻登录并开始记录考勤。",
        ),
        reality: t(
          "Approval only places someone on the approved roster and issues a green 5-character code (or links a verified account). They still must register (or redeem via Add Access with an Invitation), finish Complete Required Information, and accept required policies before their workspace is ready.",
          "获批仅代表进入录取名单并签发绿色 5 位邀请码（或关联已验证账号）。当事人仍需完成注册（或通过「使用邀请码添加权限」兑换）、完成「补全必填信息」并签署必读政策，账号才算真正就绪。",
        ),
        details: [
          t(
            "If a newly approved tutor cannot see /dashboard yet, check whether they redeemed their green code and finished Complete Required Information (including at least 1 weekday slot).",
            "若新录取的辅导伙伴尚无法进入 /dashboard，请先确认其是否已兑换绿色邀请码并完成了含至少 1 个工作日时段的「补全必填信息」。",
          ),
        ],
      },
      {
        title: t("3. Room Modes & Recurring Room Blocks", "3. 教室模式与每周常规教室占用规则"),
        myth: t(
          "Rescheduling one dated lesson or logging an extra session automatically reserves or blocks that room on the weekly room calendar.",
          "单次改期、加课或提交考勤会自动在每周教室占用表中锁定或占用该教室。",
        ),
        reality: t(
          "Pairings use three explicit room modes: Automatic (assigned by program room priority), Fixed / staff-pinned (locked by staff), or No physical room / online. Recurring room blocks apply to recurring weekly pairings ONLY — dated reschedules, extra sessions, and attendance logs are non-binding.",
          "配对支持三种明确教室模式：自动分配（按项目教室顺序分配）、固定/工作人员锁定教室、无实体教室/线上。每周教室占用冲突检测仅针对常规周配对 — 单次改期、加课与考勤记录均不形成每周固定占用锁定。",
        ),
        details: [
          t(
            "An unscheduled pairing never reserves a physical room; wait until both a weekly slot and room allocation are confirmed.",
            "尚未排定时段的配对不会占用实体教室；须待常规时段与教室分配同时确认后方算生效。",
          ),
        ],
      },
      {
        title: t("4. Program Timezone & School Calendar", "4. 项目时区与校历基准"),
        myth: t(
          "Deadlines, attendance opening times, and appeal windows follow each user's personal laptop or phone timezone.",
          "截止时间、考勤开放时间与申诉期限会按每位用户个人设备或手机的本地时区计算。",
        ),
        reality: t(
          "All program deadlines, 00:00 attendance openings, discipline appeal windows (default 5 school days, configurable in Program Settings), holidays, make-up school days, and PDF download timestamps follow the configured Program Timezone (Asia/Shanghai by default) and the maintained school calendar.",
          "全部项目截止时间、当日 00:00 考勤开放、纪律申诉期（默认 5 个上学日，可在项目设置中配置）、法定假期、调休补课日及 PDF 下载日期与时间，均统一以配置的「项目时区」（默认 Asia/Shanghai）与校历为准。",
        ),
        details: [
          t(
            "Traveling abroad does not shift your attendance opening time or verification deadline.",
            "身处其他时区不会改变考勤开放时刻或核验截止时间。",
          ),
        ],
      },
      {
        title: t("5. Policies & School Departure", "5. 政策文件更新与离校记录"),
        myth: t(
          "Policy updates are passive footnotes, and leaving the school deletes your historical tutoring records.",
          "政策更新只是参考说明，而离开学校后会删除你的历史辅导记录。",
        ),
        reality: t(
          "Published policy revisions require scrolling to the bottom and completing a 5-second timed confirmation before continuing. Marking School Departure ends active participation cleanly, grants read-only Program Overview access, and preserves your personal history.",
          "网站发布的新版政策文件均要求滚动至底部并完成 5 秒倒计时确认后方可继续。标记「离校状态」会正式结束当前活跃参与资格、授予只读项目概览权限，并完整保留你的个人历史记录。",
        ),
        details: [
          t(
            "Read published policies anytime; re-acceptance is only requested when staff publish a new policy revision.",
            "可随时查阅已发布政策；仅当管理团队发布新修订版本时才会要求重新签署确认。",
          ),
        ],
      },
    ],
  },
};
