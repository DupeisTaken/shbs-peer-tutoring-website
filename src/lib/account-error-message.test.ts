import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOCALES } from "~/i18n/config";
import {
  ACCOUNT_ERROR_CATALOG,
  SUPPORTED_ACCOUNT_ERROR_LOCALES,
} from "~/server/i18n/account-error-catalog";
import {
  EN_ACCOUNT_ERRORS,
  getAccountErrorRegistry,
  isEnglishErrorLocale,
  isKnownLocalizedAccountError,
  localizeAccountError,
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "./account-error-message";

const NON_ENGLISH_LOCALES = LOCALES.filter((locale) => locale !== "en");

describe("localizeAccountError", () => {
  it.each([
    ["Current password is incorrect.", "当前密码不正确。"],
    ["The code is incorrect or expired.", "验证码不正确或已过期。"],
    [
      "Too many password confirmations. Wait fifteen minutes before trying again.",
      "密码验证尝试次数过多，请等待 15 分钟后再试。",
    ],
    ["That address is unavailable.", "该邮箱地址不可用。"],
    [
      "Wait one minute before requesting another code.",
      "请等待 1 分钟后再获取新的验证码。",
    ],
    ["Wait one minute before resending.", "请等待 1 分钟后再重新发送。"],
    [
      "This account email is already verified.",
      "该账号邮箱已完成验证。",
    ],
    [
      "Wait one minute before sending another verification link.",
      "请等待 1 分钟后再发送新的验证链接。",
    ],
    ["That code has expired. Request a new one.", "验证码已过期，请重新获取。"],
    ["Too many attempts. Try again later.", "尝试次数过多，请稍后再试。"],
    ["Your account is not suspended.", "你的账号当前未被暂停。"],
    ["You already have a pending appeal.", "你已有一条待审核的申诉。"],
    [
      "Your account state changed. Reload and try again.",
      "你的账号状态已变更，请刷新页面后重试。",
    ],
    [
      "Suspended accounts cannot manage email addresses.",
      "已暂停的账号无法管理邮箱地址。",
    ],
    ["Email address not found.", "未找到该邮箱地址。"],
    [
      "This changed since you loaded it — refresh and try again.",
      "内容自加载以来已变更，请刷新后重试。",
    ],
    [
      "Cannot edit a retired or recovery-voided account.",
      "无法编辑已停用或已因恢复作废的账号。",
    ],
    ["Sign in again to continue.", "请重新登录以继续。"],
    ["Your account is suspended.", "你的账号已被暂停。"],
    [
      "History access changed. Sign in again before continuing.",
      "历史记录访问权限已变更，请重新登录后再继续。",
    ],
    ["This action requires a tutor account.", "此操作需要辅导伙伴账号。"],
    [
      "This action requires an active tutor account.",
      "此操作需要活跃的辅导伙伴账号。",
    ],
    [
      "Your account isn't awaiting activation.",
      "你的账号当前并非处于等待激活状态。",
    ],
    [
      "School departure is confirmed. Ask Admin or Head to review your return.",
      "你的离校状态已确认。请联系管理员或负责人审核你的返校情况。",
    ],
    [
      "Cannot update school departure for a recovery-voided account.",
      "无法更新因恢复作废账号的离校状态。",
    ],
    [
      "Admin or Head must review the original retired source's factual return.",
      "需由管理员或负责人审核原已停用来源账号的实际返校情况。",
    ],
    [
      "Only active Admin or Head reviewers can enable review-request emails.",
      "仅活跃的管理员或负责人可启用审核请求邮件。",
    ],
    [
      "Only an active Admin or Head may update school departure.",
      "仅活跃的管理员或负责人可更新离校状态。",
    ],
    [
      "A retired source permits only a factual return review; its login and capabilities remain retired.",
      "已停用的来源账号仅支持实际返校审核，其登录与权限仍保持停用状态。",
    ],
    [
      "Departure changed. Reload and review the current record.",
      "离校记录已变更，请刷新并查看当前记录。",
    ],
    [
      "There is no confirmed departure to change.",
      "当前没有已确认的离校记录可供更改。",
    ],
    [
      "A standalone Viewer already has observer access.",
      "独立观察员账号已拥有只读浏览权限。",
    ],
    ["Only active members can opt out.", "仅活跃成员可以申请退出。"],
    [
      "Only opted-out members can request reentry.",
      "仅已退出的成员可以申请重新加入。",
    ],
    ["You already have an open request.", "你已有一条未处理的申请。"],
    ["No open request to recall.", "当前没有可撤回的未处理申请。"],
    ["This request is already resolved.", "该申请已处理完毕。"],
    [
      "School departure is confirmed. Ask Head to review your return before participating.",
      "你的离校状态已确认。重新参与前，请联系负责人审核你的返校情况。",
    ],
    [
      "Update the first and last name fields to change this profile.",
      "请通过名字和姓氏字段来修改此个人资料。",
    ],
    [
      "Suspended accounts cannot change two-factor settings.",
      "已暂停的账号无法更改双重验证设置。",
    ],
    ["This login is suspended.", "此登录账号已被暂停。"],
    ["This login has been retired.", "此登录账号已停用。"],
    [
      "Cannot update academics for a retired or recovery-voided account.",
      "无法更新已停用或已因恢复作废账号的学业信息。",
    ],
    [
      "Confirm your email address and password before making account changes.",
      "在更改账号设置之前，请先确认你的邮箱地址和密码。",
    ],
    ["An unexpected error occurred.", "发生意外错误。"],
    [
      "Your current role cannot submit this change.",
      "你当前的角色无法提交此更改。",
    ],
    [
      "The action now requires review. Reload and submit a fresh request.",
      "此操作现在需要审核。请刷新页面并提交新的请求。",
    ],
    ["Admin access required.", "需要管理权限。"],
    ["Administrator access required.", "需要管理员权限。"],
    ["Head access required.", "需要负责人权限。"],
    [
      "Resolve this participation source's original account suspension or school departure through its owning workflow before activating or assigning it.",
      "在激活或分配此参与来源之前，请先通过其所属流程处理原账号的暂停或离校状态。",
    ],
    ["This module is currently turned off.", "此模块当前已关闭。"],
    ["That email is already in use.", "该邮箱地址已被使用。"],
    [
      "Verify the new email using account email settings before changing it.",
      "更改前，请先在账号邮箱设置中验证新邮箱。",
    ],
    ["Password is incorrect.", "密码不正确。"],
    ["An account no longer exists.", "账号已不存在。"],
    [
      "Only a current active Admin or Head can delete accounts.",
      "仅当前活跃的管理员或负责人可以删除账号。",
    ],
    [
      "Account details or dependencies changed. Review deletion again before confirming.",
      "账号信息或关联记录已变更。请重新核对删除内容后再确认。",
    ],
    [
      "Set a password on your account before performing this action.",
      "请先为你的账号设置密码，再执行此操作。",
    ],
    [
      "Retired or voided accounts cannot be modified.",
      "已停用或已作废的账号无法修改。",
    ],
    [
      "Use leadership transfer to change the Head.",
      "请使用负责人交接功能来更改负责人。",
    ],
    ["You are already the head.", "你已经是负责人。"],
    [
      "Leadership can only pass to an admin or coordinator.",
      "负责人职务只能移交给管理员或协调员。",
    ],
    [
      "Leadership target changed. Review the current profile.",
      "交接目标账号已变更，请查看当前个人资料。",
    ],
    [
      "This tutor's linked login was retired or recovery-voided.",
      "该辅导伙伴关联的登录账号已停用或已因恢复作废。",
    ],
    [
      "Too many attempts. Please wait a few minutes and try again.",
      "尝试次数过多，请稍等几分钟后再试。",
    ],
    [
      "Invitation changed. Retry sending the verification code.",
      "邀请已变更，请重新发送验证码。",
    ],
    [
      "This link has expired or was already used. Request another link, or sign in if you already confirmed.",
      "此链接已过期或已被使用。请重新获取链接；如果你已完成确认，请直接登录。",
    ],
    [
      "This intake has ended. Submit a new survey for the current intake.",
      "本期报名已结束，请为当前报名期重新提交问卷。",
    ],
    [
      "A selected subject or time slot is no longer available. Contact the team; your original submission time is saved.",
      "所选学科或时间段已不再可用。请联系项目团队，你原先的提交时间已保留。",
    ],
    [
      "Review the current recovery draft before making a new submission.",
      "提交新申请前，请先查看当前的恢复草稿。",
    ],
    [
      "A current active account must review this draft.",
      "必须由当前活跃的账号查看此草稿。",
    ],
    [
      "Draft source ownership or grouping changed. Management must review a new draft.",
      "草稿来源的归属或分组已变更，管理团队需重新审核新的草稿。",
    ],
    [
      "Draft adoption belongs to another submission.",
      "该草稿已被另一份提交记录采用。",
    ],
    ["Draft changed. Review it again.", "草稿已变更，请重新查看。"],
    [
      "Submit a new ordinary request from your verified account mailbox before adopting this draft.",
      "采用此草稿前，请先使用你已验证的账号邮箱提交一份新的常规申请。",
    ],
    [
      "Draft adoption changed. Read its receipt.",
      "草稿采用状态已变更，请查看其回执。",
    ],
    ["You cannot delete your own account.", "你不能删除自己的账号。"],
    [
      "Transfer leadership before deleting the head account.",
      "删除负责人账号前，请先交接负责人职务。",
    ],
    [
      "Recovery-voided accounts must be retained.",
      "因恢复作废的账号必须保留。",
    ],
    [
      "Combined account history must be retained. Update the surviving account's memberships instead.",
      "合并后的账号历史必须保留，请改为更新保留账号的身份与权限。",
    ],
    [
      "Retained tutor history must be preserved. Review historical ownership before deleting this account.",
      "已保留的辅导伙伴历史记录必须保留。删除此账号前，请先审核历史归属。",
    ],
    [
      "Retained tutee ownership must be preserved. Review historical ownership before deletion, or use Combine Accounts instead to retire a duplicate while retaining access.",
      "已保留的学习伙伴记录归属必须保留。删除前请先审核历史归属，或改用「合并账号」停用重复账号并保留访问权限。",
    ],
    [
      "Complete or withdraw the account's unconfirmed tutee intake before deleting its login.",
      "删除该登录账号前，请先完成或撤回此账号未确认的学习伙伴报名申请。",
    ],
    [
      "Scheduling notices must be retained. Suspend this account, change its memberships, or combine duplicate accounts instead of deleting it.",
      "时间安排通知必须保留。请改为暂停此账号、调整其参与身份或合并重复账号，而不要删除它。",
    ],
    [
      "This account is referenced in committed school hours reports or opening baselines and cannot be deleted.",
      "此账号已在已提交的校内学时报告或期初余额中被引用，无法删除。",
    ],
    [
      "Ask Head to review suspended participation.",
      "请联系负责人审核已暂停的参与状态。",
    ],
    [
      "Ask Head to review suspended or revoked participation.",
      "请联系负责人审核已暂停或已撤销的参与状态。",
    ],
    [
      "Account membership changed. Ask Head to review this invitation.",
      "账号成员身份已变更。请联系负责人审核此邀请。",
    ],
    [
      "This invitation changed, expired or was already used.",
      "此邀请已变更、已过期或已被使用。",
    ],
    [
      "Only Admin or Head may edit usernames.",
      "仅管理员或负责人可以修改用户名。",
    ],
    ["That username is already taken.", "该用户名已被使用。"],
    [
      "Read the confirmation and wait for its timer before confirming. Reopen it if it expired.",
      "请阅读确认说明并等待倒计时结束后再确认。若确认已过期，请重新打开。",
    ],
    [
      "The policy changed again. Reload and read the latest version.",
      "协议已再次变更，请刷新并阅读最新版本。",
    ],
    [
      "Configure SMTP before enabling email two-factor authentication.",
      "启用邮箱双重验证前，请先配置 SMTP。",
    ],
  ])("localizes %s to zh and all bundled locales", (english, chinese) => {
    expect(localizeAccountError(english, "zh")).toBe(chinese);
    expect(localizeAccountError(english, "zh-CN")).toBe(chinese);
    expect(localizeAccountError(english, "en")).toBe(english);
    expect(localizeAccountError(english, "ar")).toBe(english);

    for (const locale of NON_ENGLISH_LOCALES) {
      const localized = localizeAccountError(english, locale);
      expect(localized).not.toBe(english);
      expect(localized.trim().length).toBeGreaterThan(0);
      expect(localizeAccountError(english, `${locale}-XX`)).toBe(localized);
    }
  });

  it("localizes suspension and appeal errors across all 7 non-English locales", () => {
    expect(localizeAccountError("You already have a pending appeal.", "es")).toBe(
      "Ya tienes una apelación pendiente.",
    );
    expect(localizeAccountError("You already have a pending appeal.", "fr")).toBe(
      "Vous avez déjà un recours en attente.",
    );
    expect(localizeAccountError("You already have a pending appeal.", "de")).toBe(
      "Sie haben bereits einen ausstehenden Widerspruch.",
    );
    expect(localizeAccountError("You already have a pending appeal.", "ja")).toBe(
      "審査待ちの異議申し立てがすでにあります。",
    );
    expect(localizeAccountError("You already have a pending appeal.", "ko")).toBe(
      "이미 검토 중인 이의 제기가 있습니다.",
    );
    expect(localizeAccountError("You already have a pending appeal.", "el")).toBe(
      "Έχετε ήδη μια εκκρεμή ένσταση.",
    );
  });

  it.each([
    [
      "UNAUTHORIZED",
      "Sign in again to continue.",
      "请重新登录以继续。",
    ],
    [
      "FORBIDDEN",
      "You don't have permission to do this.",
      "你没有权限执行此操作。",
    ],
    [
      "NOT_FOUND",
      "This record is no longer available.",
      "此记录已不再可用。",
    ],
    [
      "SIGNUP_RETRY",
      "Too many attempts. Wait a moment and try again.",
      "尝试次数过多，请稍等片刻后再试。",
    ],
    [
      "CONFLICT",
      "This record changed since you loaded it. Refresh and try again.",
      "此记录自加载以来已变更，请刷新后重试。",
    ],
    [
      "PRECONDITION_FAILED",
      "This action is no longer available for the current record. Refresh and try again.",
      "当前记录已无法执行此操作，请刷新后重试。",
    ],
    [
      "SIGNUP_EDIT_CLOSED",
      "Changes are closed for this request or enrollment period.",
      "此申请或当前报名周期已关闭修改。",
    ],
    [
      "SIGNUP_RETRY_CHANGED",
      "This submission no longer matches the original request. Return to editing and submit again.",
      "此次提交与原申请不再一致。请返回编辑页面后重新提交。",
    ],
    [
      "SIGNUP_ASSIGNMENT_UNKNOWN",
      "An assigned subject on this request could not be verified. Contact the program team for help.",
      "无法验证此申请上已分配的科目。请联系项目团队协助处理。",
    ],
    [
      "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
      "Keep every subject that already has an active assignment.",
      "请保留所有已有活跃配对分配的科目。",
    ],
    [
      "SIGNUP_PERIOD_CHANGED",
      "The enrollment period changed while you were completing the form. Reload to review the current period before submitting.",
      "填写表单期间报名周期已变更。请重新加载页面，查看当前周期后再提交。",
    ],
    [
      "SIGNUP_INTENT_STALE",
      "This request changed before confirmation finished. Reload and start again from the latest version.",
      "确认完成前此申请已发生变更。请重新加载页面，并从最新版本重新开始。",
    ],
    [
      "NAME_FIELD_POLICY_CHANGED",
      "Name field policy changed. Reload settings and try again.",
      "姓名字段规则已变更，请重新加载设置后重试。",
    ],
  ])(
    "maps %s to friendly localized copy in English, fallback locales, and all 7 non-English locales",
    (rawCode, expectedEnglish, expectedChinese) => {
      const english = localizeAccountError(rawCode, "en");
      expect(english).toBe(expectedEnglish);
      expect(english).not.toBe(rawCode);
      expect(localizeAccountError(rawCode, "en-US")).toBe(english);
      expect(localizeAccountError(rawCode, "ar")).toBe(english);
      expect(localizeAccountError(rawCode, "")).toBe(english);
      expect(localizeAccountError(rawCode, "zh")).toBe(expectedChinese);
      expect(localizeAccountError(rawCode, "zh-CN")).toBe(expectedChinese);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(rawCode, locale);
        expect(localized).not.toBe(rawCode);
        expect(localized).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(rawCode, `${locale}-XX`)).toBe(localized);
      }
    },
  );

  it("localizes every student-survey, policy-acceptance, and student-workflow error across all 7 non-English locales and regional subtags", () => {
    const messages: ReadonlyArray<[string, string]> = [
      // policy-acceptance.ts
      [
        "The team must publish the policy before participation opens.",
        "团队必须先发布协议，才能开放参与。",
      ],
      [
        "Read and accept the current policy before participating.",
        "参与前请先阅读并同意当前协议。",
      ],
      [
        "Every participating tutee must read and accept the current tutee policy before formal scheduling.",
        "进行正式排期前，每位参与的学习伙伴都必须先阅读并同意当前学习伙伴协议。",
      ],
      [
        "The tutor must read and accept the current tutor policy before reentry can be approved.",
        "批准重新加入前，辅导伙伴必须先阅读并同意当前辅导伙伴协议。",
      ],
      [
        "The assigned interview chair must read and accept the current tutor policy before this decision can be applied.",
        "应用此决定前，指定的面试组长必须先阅读并同意当前辅导伙伴协议。",
      ],
      // student-survey.ts
      ["Please wait before trying again.", "请稍候再试。"],
      [
        "Configure a public HTTPS AUTH_URL before signup opens.",
        "开放报名前，请先配置公开的 HTTPS AUTH_URL。",
      ],
      [
        "You left the program this quarter and cannot submit another request until a new quarter.",
        "你已在本季度退出项目，需等到新季度才能再次提交申请。",
      ],
      [
        "You already have a current request. Sign in to manage it.",
        "你当前已有一份申请，请登录后进行管理。",
      ],
      [
        "Email delivery is unavailable. Contact the team.",
        "邮件发送服务暂不可用，请联系项目团队。",
      ],
      [
        "Tutee recruitment is currently closed. You can still preview the form.",
        "学习伙伴招募当前已关闭，你仍可预览表单。",
      ],
      [
        "Contact the team about your account.",
        "请就你的账号问题联系项目团队。",
      ],
      [
        "The policy changed. Refresh and read the current policy before submitting.",
        "协议已变更。提交前请刷新并阅读当前协议。",
      ],
      [
        "Choose distinct active subjects and available time slots.",
        "请选择不同的有效学科以及可用的时间段。",
      ],
      [
        "Sign in to the invited account before reviewing access.",
        "查看访问权限前，请先登录受邀账号。",
      ],
      [
        "Choose a password to create your account.",
        "请设置密码以创建你的账号。",
      ],
      [
        "Choose a password to finish setting up your account.",
        "请设置密码以完成账号设置。",
      ],
      [
        "The requested subjects or time slots are no longer available. Contact the team.",
        "所申请的学科或时间段已不再可用，请联系项目团队。",
      ],
      // student-workflow.ts
      [
        "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
        "该申请已处理完毕或属于已结束的季度，无法重新激活。",
      ],
      [
        "The verification deadline passed. Submit a new request.",
        "验证截止时间已过，请重新提交申请。",
      ],
      [
        "Choose a subject requested in this survey.",
        "请选择此问卷中申请的学科。",
      ],
      [
        "Choose an active subject and tutor.",
        "请选择有效的学科与活跃的辅导伙伴。",
      ],
      [
        "This subject is already assigned. Refresh the page.",
        "该学科已分配，请刷新页面。",
      ],
      [
        "Choose active availability slots.",
        "请选择有效的可用时间段。",
      ],
      [
        "You have a tutor assignment. Apply to leave this quarter instead.",
        "你已获得辅导伙伴分配，请改为申请退出本季度。",
      ],
      [
        "This request is unassigned. Use recall instead.",
        "该申请尚未分配，请改用撤回功能。",
      ],
      [
        "Your application is already awaiting review.",
        "你的申请已在等待审核。",
      ],
      [
        "Select the original request for this shared assignment.",
        "请为此共享分配选择对应的原始申请。",
      ],
      [
        "No open original request owns this assignment.",
        "当前没有未关闭的原始申请归属此分配。",
      ],
      [
        "A schedule review is already pending.",
        "已有待处理的日程审核申请。",
      ],
      [
        "This application has already been processed.",
        "该申请已处理完毕。",
      ],
      [
        "This assignment now has exact request ownership. Decline this outdated review and review its current original request.",
        "此分配现已具有明确的申请归属。请拒绝此过时的审核，并审核其当前的原始申请。",
      ],
      [
        "The tutor assignment changed. Decline this outdated application.",
        "辅导伙伴分配已变更，请拒绝此过时的申请。",
      ],
      [
        "This tutor assignment changed after the application was submitted. Decline this outdated application and review the current assignment.",
        "该辅导伙伴分配在提交申请后已发生变更。请拒绝此过时的申请，并查看当前分配。",
      ],
      [
        "Only Admin or Head can change assigned signup subjects.",
        "仅管理员或负责人可以更改已分配的报名学科。",
      ],
      [
        "An appeal has already been submitted.",
        "申诉已提交，无法重复提交。",
      ],
      [
        "Only current unverified requests can receive a signup link.",
        "仅当前未验证的申请可以接收报名链接。",
      ],
      [
        "There is no current enrollment to withdraw from.",
        "当前没有可退出的参与记录。",
      ],
      [
        "Contact staff to add an account email before requesting withdrawal.",
        "申请退出前，请联系工作人员为你的账号添加邮箱。",
      ],
      [
        "Your withdrawal request is already awaiting review.",
        "你的退出申请已在等待审核。",
      ],
      [
        "Accept the tutee policy before participating.",
        "参与前请先同意学习伙伴协议。",
      ],
      [
        "This request is flagged as invalid. Clear its flag before processing it.",
        "此申请已被标记为无效，请先清除标记后再处理。",
      ],
      [
        "The assignment changed. Reload the request.",
        "分配状态已变更，请重新加载该申请。",
      ],
      [
        "This card has already been invalidated.",
        "此记录卡已作废。",
      ],
      [
        "The five-school-day appeal window has ended. Contact the team.",
        "5 个上课日的申诉期限已结束，请联系项目团队。",
      ],
      [
        "This card already has an appeal.",
        "此记录卡已提交过申诉。",
      ],
      [
        "This appeal was already reviewed. Refresh the page.",
        "此申诉已审核完毕，请刷新页面。",
      ],
      // routers/student.ts
      [
        "Viewer cannot acquire participant membership.",
        "观察员账号无法获得参与者身份。",
      ],
      [
        "This account cannot accept that policy.",
        "此账号无法同意该协议。",
      ],
      [
        "Policy changed. Read the latest version.",
        "协议已变更，请阅读最新版本。",
      ],
      // request-invalidity.ts
      [
        "Only public tutor applications can be flagged here.",
        "此处仅可标记公开的辅导伙伴申请。",
      ],
      [
        "Only open signup requests can be flagged.",
        "仅未关闭的报名申请可以被标记。",
      ],
      [
        "Use the original public signup request's review controls.",
        "请使用原公开报名申请的审核控件。",
      ],
      [
        "Only current signup requests can be flagged.",
        "仅当前的报名申请可以被标记。",
      ],
      // routers/messaging.ts
      ["Choose recipients.", "请选择收件人。"],
      [
        "Review the supervision notice before sending.",
        "发送前请先查看监管提示。",
      ],
      [
        "This send was already used for a different message.",
        "此次发送凭证已用于另一条消息。",
      ],
      [
        "Please wait before sending more messages.",
        "请稍候再发送更多消息。",
      ],
      [
        "Refresh Messages and review the supervision notice before sending a new message.",
        "发送新消息前，请刷新消息页面并查看监管提示。",
      ],
      [
        "One or more contacts are no longer available. Refresh contacts and review your selection. Nothing was sent.",
        "一个或多个联系人已不可用。请刷新联系人列表并核对你的选择。消息尚未发送。",
      ],
      // routers/crew.ts, crew/observation-time.ts, room-references.ts, membership.ts
      ["Record at least one room.", "请至少记录一间教室。"],
      [
        "Record at most 200 rooms per patrol.",
        "每次巡查最多可记录 200 间教室。",
      ],
      [
        "That patrol submission already exists with different observations.",
        "该巡查提交记录已存在，且包含不同的观察数据。",
      ],
      ["Active crew access required.", "需要活跃的巡查队权限。"],
      [
        "Record each room once per patrol.",
        "每次巡查中每间教室只能记录一次。",
      ],
      [
        "Observation times cannot be in the future (one minute of clock difference is allowed).",
        "观察时间不能晚于当前时间（允许 1 分钟时钟偏差）。",
      ],
      [
        "A selected room no longer exists. Refresh the room list and select the room used.",
        "所选教室已不存在。请刷新教室列表并重新选择实际使用的教室。",
      ],
      [
        "Tutor account ownership changed while waiting for lock. Refresh and try again.",
        "等待锁定期间辅导伙伴账号归属已变更。请刷新后重试。",
      ],
      [
        "Cannot modify membership for a retired or recovery-voided account.",
        "无法修改已停用或已因恢复作废账号的成员身份。",
      ],
      [
        "The opt-out cooldown hasn't elapsed yet.",
        "退出冷静期尚未结束。",
      ],
      [
        "Membership changed since this request. Decline it and review the current roster.",
        "自此申请提交以来成员身份已变更。请拒绝此申请并查看当前名单。",
      ],
      // session-planning/index.ts, session-planning-calendar.ts, session-planning-delivery.ts, room-occupancy.ts, personal-schedule.ts
      [
        "This account cannot change sessions.",
        "此账号无法更改辅导场次。",
      ],
      [
        "Only this active tutor can file the formal request.",
        "仅此活跃的辅导伙伴可以提交正式申请。",
      ],
      [
        "A participant needs an active linked account and mailbox before formal scheduling.",
        "进行正式排期前，参与者需要拥有活跃的关联账号与邮箱。",
      ],
      [
        "This request key was already used with different choices.",
        "此请求凭证已用于其他选项。",
      ],
      [
        "This dated session no longer exists.",
        "该日期的辅导场次已不存在。",
      ],
      [
        "The session changed. Reload before continuing.",
        "辅导场次已变更，请刷新后再继续。",
      ],
      [
        "This session has started or is no longer available for scheduling.",
        "该辅导场次已开始或已不可再调整日程。",
      ],
      [
        "The assignment or roster changed. Reload the session.",
        "配对分配或成员名单已变更，请重新加载该场次。",
      ],
      [
        "The tutor needs a linked account and mailbox.",
        "辅导伙伴需要拥有已关联的账号和邮箱。",
      ],
      ["Scheduling request not found.", "未找到该排期申请。"],
      [
        "Choose a valid 45-minute time in the program timezone.",
        "请在项目时区内选择一个有效的 45 分钟时间段。",
      ],
      [
        "The proposed lesson must start in the future.",
        "提议的辅导时间必须晚于当前时间。",
      ],
      [
        "Choose a date within this program period.",
        "请选择当前项目周期内的日期。",
      ],
      ["That room no longer exists.", "该教室已不存在。"],
      [
        "That time conflicts with another tutor, learner or room commitment.",
        "该时间与其他辅导伙伴、学习伙伴或教室的安排冲突。",
      ],
      [
        "The tutor still needs the original session window. Choose a nonoverlapping time.",
        "辅导伙伴仍需保留原场次时间窗口，请选择一个不重叠的时间。",
      ],
      [
        "That time is held by another pending scheduling request.",
        "该时间已被另一条待处理的排期申请预留。",
      ],
      [
        "That room is blocked during this time.",
        "该教室在此时间段已被锁定不可用。",
      ],
      [
        "That time conflicts with a recurring assignment.",
        "该时间与固定周期的配对安排冲突。",
      ],
      [
        "An existing physical lesson requires review before restoring this commitment.",
        "恢复此场次安排前，需要先审核已有线下辅导记录。",
      ],
      ["An active tutor account is required.", "需要活跃的辅导伙伴账号。"],
      [
        "Select the current scheduling request.",
        "请选择当前的排期申请。",
      ],
      [
        "This offer is no longer available for a counteroffer.",
        "此提议已不可再提出反提议。",
      ],
      [
        "Only this session's tutee can suggest a change.",
        "仅此场次的学习伙伴可以提出时间调整建议。",
      ],
      ["This profile's owner changed.", "此资料的归属账号已变更。"],
      [
        "Select a current learner in this dated session.",
        "请选择该日期场次中的当前学习伙伴。",
      ],
      [
        "A scheduling request is already open for these learners.",
        "这些学习伙伴已有正在进行的排期申请。",
      ],
      [
        "No room is available for this session. Choose another time or Online.",
        "该场次暂无可用教室。请选择其他时间或改为线上进行。",
      ],
      [
        "Only an unstarted extra session can be proposed for cancellation.",
        "仅未开始的加课场次可以提议取消。",
      ],
      [
        "A reschedule suggestion cannot authorize an extra lesson.",
        "改期建议不能用于批准新增额外场次。",
      ],
      ["The suggestion no longer exists.", "该建议已不存在。"],
      [
        "The suggestion changed or does not exactly match this proposal.",
        "该建议已变更，或与此提议不完全一致。",
      ],
      [
        "This request does not belong to your session.",
        "此申请不属于你的辅导场次。",
      ],
      [
        "This offer is no longer current. Reload its outcome.",
        "此提议已不是最新状态，请重新加载查看结果。",
      ],
      [
        "Your response is already recorded or is not required.",
        "你的回复已记录，或当前无需回复。",
      ],
      [
        "A cancellation response does not propose another time.",
        "回复取消提议时不可附带备选时间。",
      ],
      [
        "Your group rejection is already used. Ask for separate rescheduling.",
        "你已使用过小组拒绝机会，请申请分开改期。",
      ],
      [
        "Supply an alternative available time.",
        "请提供一个可用的备选时间。",
      ],
      [
        "Separate rescheduling is not available for this request.",
        "此申请不支持分开改期。",
      ],
      [
        "The split request changed. Reload first.",
        "分拆申请已变更，请先重新加载。",
      ],
      [
        "The original session has started or its roster changed. Reload the split outcome.",
        "原场次已开始或其名单已变更，请重新加载分拆结果。",
      ],
      ["History access is unavailable.", "历史记录暂不可访问。"],
      [
        "Accept the tutee policy before entering the tutee area.",
        "进入学习伙伴专区前，请先同意学习伙伴协议。",
      ],
      ["Tutor access is required.", "需要辅导伙伴权限。"],
      [
        "The executing tutor profile is unavailable.",
        "执行此场次的辅导伙伴资料不可用。",
      ],
      [
        "The executing learner profile is unavailable.",
        "参与此场次的学习伙伴资料不可用。",
      ],
      [
        "The executing response profile is unavailable.",
        "对应的回复资料不可用。",
      ],
      [
        "The dated session changed. Reload before recording attendance.",
        "该日期场次已变更，记录考勤前请先重新加载。",
      ],
      [
        "Attendance is available after this scheduled session ends.",
        "该已安排场次结束后才可记录考勤。",
      ],
      [
        "The session roster or assignments changed. Ask management to review this dated record.",
        "该场次的名单或配对分配已变更，请联系管理团队审核此日期记录。",
      ],
      [
        "Attendance already exists for this dated session.",
        "该日期场次已有考勤记录。",
      ],
      [
        "This session has no active commitments.",
        "此场次当前没有活跃的参与安排。",
      ],
      [
        "This tutoring date required explicit agreement before attendance could be recorded.",
        "此辅导日期需要先获得明确同意，才能记录考勤。",
      ],
      [
        "Select exactly one original membership authority.",
        "请仅选择一项原始成员身份归属。",
      ],
      [
        "The manual publication's original actor needs review.",
        "该手动发布记录的原始关联对象需要审核。",
      ],
      [
        "The original request membership changed.",
        "原始申请的成员身份已变更。",
      ],
      [
        "Legacy publication release requires an exact detached manual membership.",
        "解除旧版手动发布记录需要匹配明确的独立手动成员身份。",
      ],
      [
        "The manual assignment's period changed.",
        "该手动分配所属的项目周期已变更。",
      ],
      [
        "This publication has exact request authority. Review its original enrollment before manual withdrawal.",
        "此发布记录关联着明确的原始申请，请先审核其原始报名后再进行手动退出。",
      ],
      [
        "Choose a 45-minute planned session within one school date.",
        "请在同一上课日内选择一个 45 分钟的计划场次。",
      ],
      [
        "Too many dated commitments to safely review this weekly change.",
        "已有过多具体日期的场次安排，无法安全评估此次每周调整。",
      ],
      [
        "Too many pending offers to safely review this weekly change.",
        "已有过多待处理的排期提议，无法安全评估此次每周调整。",
      ],
      [
        "The weekly change conflicts with an agreed dated session.",
        "此次每周时间调整与已确认的具体日期场次冲突。",
      ],
      [
        "The weekly change conflicts with a pending dated offer.",
        "此次每周时间调整与待处理的具体日期提议冲突。",
      ],
      [
        "A current participant account is required.",
        "需要当前有效的参与者账号。",
      ],
      [
        "Please wait before retrying this notice again.",
        "请稍候再重试发送此通知。",
      ],
      [
        "Only the recipient or an administrator can retry this notice.",
        "仅收件人或管理员可以重试发送此通知。",
      ],
      [
        "Too many dated room bookings to safely review this change.",
        "已有过多具体日期的教室预订，无法安全评估此更改。",
      ],
      [
        "Too many dated reservations to safely review this room block.",
        "已有过多具体日期的预约记录，无法安全评估此教室时段锁定。",
      ],
      [
        "That room block conflicts with an agreed dated session or pending offer.",
        "此教室时段锁定与已确认的具体日期场次或待处理提议冲突。",
      ],
      ["Meeting not found.", "未找到该会议。"],
      [
        "Ratings are required for a held session.",
        "已开展的辅导场次必须填写评分。",
      ],
      [
        "Attendance cannot be submitted for a future school date.",
        "不能为未来的上课日期提交考勤。",
      ],
      [
        "Dated session not found for this tutor.",
        "未找到该辅导伙伴对应的日期场次。",
      ],
      [
        "The attendance date or pairing does not match this dated session.",
        "考勤日期或配对与此日期场次不匹配。",
      ],
      ["Pairing not found for this tutor.", "未找到该辅导伙伴对应的配对。"],
      [
        "Enter actual start and end times for an assignment awaiting scheduling.",
        "请为待排期分配填写实际开始和结束时间。",
      ],
      ["End time must be after start time.", "结束时间必须晚于开始时间。"],
      [
        "Attendance already exists for this block. Correct the existing entry instead.",
        "该时段已存在考勤记录，请更正现有记录。",
      ],
      [
        "This tutoring date required explicit agreement. Record the agreed dated session from the schedule.",
        "此辅导日期需要明确同意，请从日程中记录已确认的日期场次。",
      ],
      [
        "The pairing schedule changed. Reload before recording attendance.",
        "配对日程已变更，记录考勤前请先重新加载。",
      ],
      [
        "The assignment roster or subjects changed. Reload before recording attendance.",
        "分配名单或科目已变更，记录考勤前请先重新加载。",
      ],
      ["Record each tutee exactly once.", "每位学习伙伴只能记录一次。"],
      [
        "Selected tutee is not on any of these pairings.",
        "所选学习伙伴不在这些配对中。",
      ],
      [
        "Record attendance for every tutee in the selected block.",
        "请为所选时段中的每位学习伙伴记录考勤。",
      ],
      [
        "Cannot card a tutee who is not on these pairings.",
        "不能为不在这些配对中的学习伙伴开具记录卡。",
      ],
      [
        "Combined attendance requires every selected student to have the same complete set of subjects.",
        "合并考勤要求每位所选学习伙伴具有完全相同的科目组合。",
      ],
      [
        "This combined group needs repair. Repair or split it before recording attendance.",
        "此合并分组需要修复，请在记录考勤前先修复或拆分。",
      ],
      [
        "Attendance already covers part of this time. Ask management to correct the saved block, including any combined subjects.",
        "该时间段已有部分考勤记录。请联系管理团队更正已保存的时段（包括合并科目）。",
      ],
    ];

    const regionalSubtags: Record<string, string> = {
      zh: "zh-CN",
      es: "es-MX",
      fr: "fr-CA",
      ja: "ja-JP",
      ko: "ko-KR",
      el: "el-GR",
      de: "de-AT",
    };

    for (const [english, expectedChinese] of messages) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "ar")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedChinese);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedChinese);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, regionalSubtags[locale]!)).toBe(
          localized,
        );
      }
    }
  });

  it("localizes prefix-formatted 'Complete required fields: ...' errors across all 8 locales", () => {
    const raw = "Complete required fields: firstName, gradeLevel.";
    expect(localizeAccountError(raw, "en")).toBe(
      "Complete the required signup fields.",
    );
    expect(localizeAccountError(raw, "ar")).toBe(
      "Complete the required signup fields.",
    );
    expect(localizeAccountError(raw, "zh")).toBe(
      "请填写所有必填的报名信息。",
    );
    expect(localizeAccountError(raw, "zh-CN")).toBe(
      "请填写所有必填的报名信息。",
    );

    for (const locale of NON_ENGLISH_LOCALES) {
      const localized = localizeAccountError(raw, locale);
      expect(localized).not.toBe(raw);
      expect(localized).not.toBe("Complete the required signup fields.");
      expect(localized.trim().length).toBeGreaterThan(0);
      expect(localizeAccountError(raw, `${locale}-XX`)).toBe(localized);
    }
  });

  it("localizes every tutor-workspace backend error across all 7 non-English locales and regional subtags", () => {
    const messages: ReadonlyArray<[string, string]> = [
      // tutor.ts
      ["Announcement not found.", "未找到该公告。"],
      [
        "Current pairing not found for this tutor.",
        "未找到该辅导伙伴当前的配对。",
      ],
      ["Time slot not found.", "未找到该时间段。"],
      [
        "Only the assigned Admin or Head chair can set the interview time.",
        "仅指定的管理员或负责人面试组长可以设置面试时间。",
      ],
      ["This qualification request was recalled.", "此辅导资格申请已被撤回。"],
      [
        "This interview has already been decided and can no longer be rescheduled.",
        "此面试已作出决定，无法再重新安排时间。",
      ],
      ["This interview is closed.", "此面试已结束。"],
      ["You are not on this interview panel.", "你不在此面试评审小组中。"],
      [
        "An active assigned interview chair is required.",
        "需要活跃且已指定的面试组长。",
      ],
      [
        "Only the head interviewer can record the decision.",
        "仅面试组长可以记录最终决定。",
      ],
      [
        "This application cannot receive this interview decision.",
        "此申请无法接收该面试决定。",
      ],
      [
        "Report interview duration, completion time and attendance before approving.",
        "批准前请先填写面试时长、完成时间和出席情况。",
      ],
      [
        "This interview has already been decided. Reload its current outcome.",
        "此面试已作出决定。请重新加载查看当前结果。",
      ],
      [
        "Add a valid applicant email before approving so tutor registration can be prepared.",
        "批准前请先填写有效的申请人邮箱，以便准备辅导伙伴注册。",
      ],
      [
        "Tutor registration could not be prepared. Review the application's existing account or invitation before approving.",
        "无法准备辅导伙伴注册。批准前请先审核该申请对应的现有账号或邀请。",
      ],
      [
        "That tutee isn't on one of your pairings.",
        "该学习伙伴不在你的配对中。",
      ],
      [
        "Tutees apply to leave the quarter from their own account. Use schedule rejection for scheduling problems.",
        "学习伙伴需通过自己的账号申请退出本季度。如遇时间冲突，请使用日程拒绝功能。",
      ],
      [
        "An opt-out for this tutee is already pending.",
        "该学习伙伴的退出申请已在待生效状态。",
      ],
      // room-allocation.ts, room-bookings.ts, tutor-scheduling.ts
      [
        "This pairing changed. Reload it before saving your schedule or room choice.",
        "此配对已变更。保存日程或教室选择前请先重新加载。",
      ],
      [
        "Explicitly release the fixed room before switching to automatic allocation.",
        "切换到自动分配前，请先明确解除固定教室。",
      ],
      [
        "Choose a room for a fixed allocation.",
        "固定分配需要选择一间教室。",
      ],
      ["This room no longer exists.", "此教室已不存在。"],
      [
        "This combined group needs repair. Every student must have the same complete set of subjects. Repair or split the group before scheduling it.",
        "此合并配对组需要修复。每位学习伙伴都必须拥有完全相同的全套科目。请先修复或拆分该组后再安排时间。",
      ],
      [
        "That slot would double-book a fixed room in one program period.",
        "该时间段会导致同一项目周期内的固定教室重复预订。",
      ],
      [
        "That room is unavailable during the selected time.",
        "该教室在所选时间段不可用。",
      ],
      [
        "That room is already booked during the selected time.",
        "该教室在所选时间段已被预订。",
      ],
      [
        "That room is reserved by an agreed dated session or pending offer.",
        "该教室已被已确认的具体日期场次或待处理提议预留。",
      ],
      [
        "This time overlaps another blocked period for the room.",
        "此时间与该教室的其他不可用时段重叠。",
      ],
      [
        "That room already has a planned booking during this time.",
        "该教室在此时间段已有计划预订。",
      ],
      [
        "This blocked period no longer exists. Refresh the room list.",
        "此不可用时段已不存在，请刷新教室列表。",
      ],
      [
        "That slot would double-book a room in one program period.",
        "该时间段会导致同一项目周期内的教室重复预订。",
      ],
      [
        "This tutor already has another assigned teaching block during the selected time. Choose a different time or combine eligible assignments first.",
        "该辅导伙伴在所选时间段已有其他已分配的辅导时段。请选择其他时间，或先合并符合条件的配对分配。",
      ],
      [
        "That slot would overlap two independent teaching blocks for the same tutor in one program period.",
        "该时间段会导致同一辅导伙伴在同一项目周期内的两个独立辅导时段重叠。",
      ],
      [
        "This change would leave a combined group with incomplete student and subject coverage. Repair or split the group before editing its assignments.",
        "此更改会导致合并配对组的学习伙伴与科目覆盖不完整。请先修复或拆分该组，再编辑其配对分配。",
      ],
      // pairing-groups.ts
      [
        "Pairings or schedules changed. Reload before saving this group draft.",
        "配对或日程已变更。保存此配对组草稿前请先重新加载。",
      ],
      ["Unknown or duplicate pairing group.", "未知或重复的配对组。"],
      [
        "Choose each of your current, populated assignments at most once.",
        "当前包含学习伙伴的每项配对分配最多只能选择一次。",
      ],
      [
        "Choose an available catalog time slot.",
        "请选择一个可用的目录时间段。",
      ],
      [
        "Keep current time requires the same complete, scheduled group. Choose a time or Awaiting schedule.",
        "「保留当前已确认时间」要求配对组成员保持完全一致且已排定时间。请重新选择时间段或改为「待安排时间」。",
      ],
      [
        "This group needs repair. Every student must have every selected subject before scheduling.",
        "此配对组需要修复。安排时间前，每位学习伙伴都必须拥有所有所选科目。",
      ],
      // routers/qualification-application.ts, qualification-applications.ts, qualifications.ts
      [
        "You already have an open request for this subject and level.",
        "你已有一条针对此科目与等级的待处理申请。",
      ],
      [
        "Choose a new subject or a higher offered level that is not already approved.",
        "请选择尚未获批的新科目或更高的可选等级。",
      ],
      ["Qualification request not found.", "未找到该辅导资格申请。"],
      [
        "Only open qualification requests can be recalled.",
        "仅待处理的辅导资格申请可以撤回。",
      ],
      [
        "Only Admin or Head may review qualification requests.",
        "仅管理员或负责人可以审核辅导资格申请。",
      ],
      [
        "Use the initial application workflow for this applicant.",
        "请对此申请人使用首次申请审核流程。",
      ],
      [
        "This qualification request has already been decided.",
        "此辅导资格申请已作出决定。",
      ],
      [
        "Another Admin or Head must review your qualification request.",
        "你的辅导资格申请必须由另一位管理员或负责人审核。",
      ],
      [
        "Recorded service can only be retained when approving a completed qualification interview.",
        "仅在批准已完成的资格面试时，才可沿用已记录的面试服务时数。",
      ],
      [
        "An interview is required before rejecting a qualification request.",
        "拒绝辅导资格申请前，必须先进行面试。",
      ],
      [
        "The assigned Admin or Head chair must record the interview decision.",
        "必须由指定的管理员或负责人面试组长记录面试决定。",
      ],
      [
        "The requested subject is no longer offered.",
        "所申请的科目已不再开设。",
      ],
      [
        "The approved qualification has no recorded grants.",
        "已批准的资格没有记录任何授权科目。",
      ],
      ["Choose an active subject and level.", "请选择有效的科目与等级。"],
      ["Choose an active tutor.", "请选择一位活跃的辅导伙伴。"],
      [
        "Choose a tutor with an approved qualification for this subject.",
        "请选择已获批此科目辅导资格的辅导伙伴。",
      ],
      ["Choose an active catalogue subject.", "请选择目录中的有效科目。"],
      // subject-willingness.ts
      ["Tutor or subject not found.", "未找到该辅导伙伴或科目。"],
      ["Choose an active subject.", "请选择有效科目。"],
      // meeting-excuse.ts & imported-records.ts
      [
        "Staff recorded attendance for this meeting. Ask staff to correct it.",
        "工作人员已记录本次会议考勤，如需更正请联系工作人员。",
      ],
      [
        "This action includes imported historical evidence. Its recorded source values are preserved. Use an operator-reviewed archive recovery to correct or remove it.",
        "此操作涉及导入的历史记录，其原始记录值受保护。如需更正或移除，请使用经操作员审核的归档恢复流程。",
      ],
      // interviews.ts & interview-hours.ts
      [
        "Assign at least three distinct interviewers.",
        "请至少指定 3 位不同的面试评审。",
      ],
      [
        "Every panelist needs an active tutor account.",
        "每位面试评审都需要拥有活跃的辅导伙伴账号。",
      ],
      [
        "Select an Admin or Head panelist as chair.",
        "请选择一位管理员或负责人评审担任面试组长。",
      ],
      [
        "The panel needs a staff-confirmed tutor qualified in an applicant subject.",
        "面试评审小组中必须至少包含一名经工作人员确认、具备申请人所报科目资格的辅导伙伴。",
      ],
      [
        "Assign a valid interview panel first.",
        "请先指定有效的面试评审小组。",
      ],
      [
        "Every panelist must vote before the decision.",
        "所有面试评审均须完成投票后才能作出决定。",
      ],
      [
        "Only the selected panel chair may break a tie.",
        "仅指定的面试组长可以在平票时作出裁定。",
      ],
      [
        "The decision must follow the panel majority.",
        "最终决定必须遵循面试评审小组的多数意见。",
      ],
      [
        "Recorded interview service changed or is incomplete. Reload and review its recorded attendance and source credits.",
        "已记录的面试服务时数已变更或不完整。请重新加载并核对已记录的出席情况与原始时数。",
      ],
      [
        "Attendance must name original interview participants, with a valid past completion and duration.",
        "出席记录必须包含原面试参与者，并填写有效的过去完成时间与时长。",
      ],
      [
        "An original interview participant no longer exists. Review that historical identity before correcting service.",
        "一位原面试参与者已不存在。更正服务时数前请先核查该历史身份记录。",
      ],
      [
        "Record completion only after the interview.",
        "请在面试结束后再记录完成信息。",
      ],
      [
        "Attendance must name assigned panelists only.",
        "出席人员只能填写已指定的面试评审。",
      ],
      [
        "Interview service was already recorded. Use the management correction workflow before approving.",
        "面试服务时数已记录。批准前请先通过管理更正流程处理。",
      ],
      [
        "An interview credit identifier belongs to another adjustment. Review it before recording hours.",
        "面试时数标识属于另一条调整记录。记录时数前请先核查。",
      ],
      // tutors/promote.ts & tutor-promotion.ts
      [
        "Applicant account linkage changed. Reload before approving.",
        "申请人的账号关联状态已变更，批准前请先重新加载。",
      ],
      [
        "This login was combined into another account. Ask Head to review the surviving account before approving.",
        "此登录账号已合并至其他账号。批准前请联系负责人审核保留账号。",
      ],
      [
        "Account access is suspended. Ask Head to review the account before approving tutoring.",
        "该账号访问权限已被暂停。批准辅导权限前，请联系负责人审核该账号。",
      ],
      [
        "Tutoring access was revoked. Ask Head to restore tutoring access before approving this application.",
        "辅导伙伴权限已被撤销。批准此申请前，请联系负责人恢复辅导伙伴权限。",
      ],
      [
        "Account already belongs to another tutor.",
        "该账号已关联至另一位辅导伙伴。",
      ],
      [
        "Account and tutor ownership differ. Ask Head to review the account linkage before approving.",
        "账号与辅导伙伴的归属不一致。批准前请联系负责人审核账号关联。",
      ],
      // tutor-workload.ts, period.ts, trpc.ts
      [
        "An active linked tutor account is required.",
        "需要活跃且已关联的辅导伙伴账号。",
      ],
      [
        "Inactive tutors have a locked preferred maximum of zero.",
        "非活跃辅导伙伴的偏好上限已锁定为 0。",
      ],
      [
        "No active program period. Create or seed one first.",
        "当前没有活跃的项目周期，请先创建或初始化一个周期。",
      ],
      [
        "Use the qualification request decision controls. Request history cannot be deleted.",
        "请使用辅导资格申请决定控件。申请历史记录无法删除。",
      ],
      [
        "This request already has a review or final decision; its panel history must be retained.",
        "此申请已有审核记录或最终决定，其评审小组历史必须保留。",
      ],
      [
        "Submitted for Head approval. No live changes have been applied.",
        "已提交给负责人审核，当前未应用任何实时更改。",
      ],
      [
        "Submitted for management approval. No live changes have been applied.",
        "已提交给管理团队审核，当前未应用任何实时更改。",
      ],
      ["This action requires an administrator.", "此操作需要管理员权限。"],
      [
        "Interview service changed while this review waited. Reload the current evidence.",
        "等待审核期间面试服务时数已变更，请重新加载当前记录。",
      ],
    ];

    const regionalSubtags: Record<string, string> = {
      zh: "zh-CN",
      es: "es-MX",
      fr: "fr-CA",
      ja: "ja-JP",
      ko: "ko-KR",
      el: "el-GR",
      de: "de-AT",
    };

    for (const [english, expectedChinese] of messages) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "ar")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedChinese);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedChinese);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, regionalSubtags[locale]!)).toBe(
          localized,
        );
      }
    }
  });

  it("localizes dynamic tutor meeting cutoff and pairing-group missing assignment errors across all 8 locales", () => {
    const cases: ReadonlyArray<{
      raw: string;
      expectedZh: string;
      preservedToken: string;
    }> = [
      {
        raw: "Too late to excuse — this meeting is within 45 minutes.",
        expectedZh: "已超过请假截止时间——距离本次会议开始不足 45 分钟。",
        preservedToken: "45",
      },
      {
        raw: "Too late to change — this meeting is within 45 minutes.",
        expectedZh: "已超过更改截止时间——距离本次会议开始不足 45 分钟。",
        preservedToken: "45",
      },
      {
        raw: "Every student must have every selected subject. Missing assignments: Alice: Physics; Bob: Chemistry",
        expectedZh:
          "每位学习伙伴都必须已分配所有所选科目。缺少的配对分配：Alice: Physics; Bob: Chemistry",
        preservedToken: "Alice: Physics; Bob: Chemistry",
      },
    ];

    for (const { raw, expectedZh, preservedToken } of cases) {
      expect(localizeAccountError(raw, "en")).toBe(raw);
      expect(localizeAccountError(raw, "en-US")).toBe(raw);
      expect(localizeAccountError(raw, "ar")).toBe(raw);
      expect(localizeAccountError(raw, "zh")).toBe(expectedZh);
      expect(localizeAccountError(raw, "zh-CN")).toBe(expectedZh);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(raw, locale);
        expect(localized).not.toBe(raw);
        expect(localized).toContain(preservedToken);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(raw, `${locale}-XX`)).toBe(localized);
      }
    }
  });

  it("localizes program-time, patrol correction, and patrol-credit lock errors across all 8 locales", () => {
    const messages: ReadonlyArray<[string, string]> = [
      ["Invalid program date or time zone.", "项目日期或时区无效。"],
      ["Invalid calendar date.", "日历日期无效。"],
      [
        "This time occurs twice because of daylight saving. Choose another time.",
        "受夏令时切换影响，该时间会出现两次，请选择其他时间。",
      ],
      [
        "This time does not exist because of daylight saving. Choose another time.",
        "受夏令时切换影响，该时间不存在，请选择其他时间。",
      ],
      [
        "Patrol changed. Reload before correcting it.",
        "巡查记录已变更，请重新加载后再更正。",
      ],
      [
        "Include each observation exactly once.",
        "每条观察记录只能且必须包含一次。",
      ],
      [
        "Account changed. Reload before submitting.",
        "账号状态已变更，请重新加载后再提交。",
      ],
    ];

    const regionalSubtags: Record<string, string> = {
      zh: "zh-CN",
      es: "es-MX",
      fr: "fr-CA",
      ja: "ja-JP",
      ko: "ko-KR",
      el: "el-GR",
      de: "de-AT",
    };

    for (const [english, expectedChinese] of messages) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "ar")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedChinese);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedChinese);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, regionalSubtags[locale]!)).toBe(
          localized,
        );
      }
    }
  });

  it("localizes program-email and school-calendar errors across all 8 locales", () => {
    const messages: ReadonlyArray<[string, string]> = [
      [
        "The setting changed. Reload and try again.",
        "设置已变更，请重新加载后重试。",
      ],
      [
        "Configure email delivery before enabling notifications.",
        "启用通知前，请先配置邮件发送服务。",
      ],
      [
        "The school calendar changed. Reload before saving.",
        "学校日历已变更，请重新加载后再保存。",
      ],
      [
        "The school calendar changed. Reload the holiday range before saving.",
        "学校日历已变更，保存前请先重新加载假期日期范围。",
      ],
      [
        "Every original holiday date must currently be an active school closure.",
        "原假期中的每一天当前都必须是生效中的停课日期。",
      ],
      [
        "The school calendar changed. Reload before resetting.",
        "学校日历已变更，请重新加载后再重置。",
      ],
      [
        "Only active school closures can be reset as a holiday.",
        "只有生效中的停课日期可以按假期恢复常规安排。",
      ],
    ];

    const regionalSubtags: Record<string, string> = {
      zh: "zh-CN",
      es: "es-MX",
      fr: "fr-CA",
      ja: "ja-JP",
      ko: "ko-KR",
      el: "el-GR",
      de: "de-AT",
    };

    for (const [english, expectedChinese] of messages) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "ar")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedChinese);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedChinese);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, regionalSubtags[locale]!)).toBe(
          localized,
        );
      }
    }
  });

  it("uses canonical HEAD role glossary terms across es, de, ja, and ko", () => {
    expect(localizeAccountError("Head access required.", "es")).toBe(
      "Se requiere acceso de Responsable.",
    );
    expect(localizeAccountError("Head access required.", "de")).toBe(
      "Leiterzugriff erforderlich.",
    );
    expect(localizeAccountError("Head access required.", "ja")).toBe(
      "代表権限が必要です。",
    );
    expect(localizeAccountError("Head access required.", "ko")).toBe(
      "대표 권한이 필요합니다.",
    );

    const headSamples = [
      "Only active Admin or Head reviewers can enable review-request emails.",
      "School departure is confirmed. Ask Admin or Head to review your return.",
      "Admin or Head must review the original retired source's factual return.",
      "Only an active Admin or Head may update school departure.",
      "School departure is confirmed. Ask Head to review your return before participating.",
      "Only a current active Admin or Head can delete accounts.",
      "Submitted for Head approval. No live changes have been applied.",
    ];
    for (const message of headSamples) {
      expect(localizeAccountError(message, "es")).toContain("Responsable");
      expect(localizeAccountError(message, "es")).not.toContain("Director");
      expect(localizeAccountError(message, "de")).toContain("Leiter");
      expect(localizeAccountError(message, "de")).not.toContain("Leitung");
      expect(localizeAccountError(message, "ja")).toContain("代表");
      expect(localizeAccountError(message, "ja")).not.toContain("責任者");
      expect(localizeAccountError(message, "ko")).toContain("대표");
      expect(localizeAccountError(message, "ko")).not.toContain("총괄");
    }
  });

  it("localizes admin program, field, and i18n errors across all 8 locales", () => {
    const messages: ReadonlyArray<[string, string]> = [
      [
        "Notification requirements changed. Reload settings and try again.",
        "通知要求已变更，请重新加载设置后重试。",
      ],
      [
        "The tutoring notice changed. Reload before saving.",
        "辅导通知已变更，请重新加载后再保存。",
      ],
      [
        "The tutoring notice changed. Reload before removing it.",
        "辅导通知已变更，请重新加载后再移除。",
      ],
      [
        "The program time zone changed. Reload and review the latest setting.",
        "项目时区已变更，请重新加载并查看最新设置。",
      ],
      [
        "Create an active program period first.",
        "请先创建一个活跃的项目周期。",
      ],
      [
        "The program period changed. Reload before saving.",
        "项目周期已变更，请重新加载后再保存。",
      ],
      [
        "Closing time must be after opening time.",
        "关闭时间必须晚于开放时间。",
      ],
      [
        "This field is locked or does not exist.",
        "此字段已锁定或不存在。",
      ],
      [
        "The field changed. Reload settings and try again.",
        "该字段已变更，请重新加载设置后重试。",
      ],
      [
        "Language management or translation access required.",
        "需要语言管理或翻译权限。",
      ],
      [
        "That is already a built-in language.",
        "该语言已是内置语言。",
      ],
      ["That language already exists.", "该语言已存在。"],
      [
        "English is the required fallback and can't be hidden.",
        "英语为必需的回退语言，无法隐藏。",
      ],
      ["Language not found.", "未找到该语言。"],
      [
        "This language code is not a valid locale and can't be enabled.",
        "该语言代码不是有效的区域设置代码，无法启用。",
      ],
      [
        "Duplicate language codes are not allowed.",
        "不允许重复的语言代码。",
      ],
      ["Built-in languages can't be removed.", "无法移除内置语言。"],
      [
        "This language is no longer available. Reload and choose an existing language.",
        "该语言已不再可用，请重新加载并选择现有语言。",
      ],
      ["Unknown translation key.", "未知的翻译键。"],
      [
        "The source message cannot be validated. Leave the current translation unchanged and contact the program team.",
        "无法验证源消息。请保持当前翻译不变，并联系项目团队。",
      ],
    ];

    const regionalSubtags: Record<string, string> = {
      zh: "zh_CN",
      es: "es-MX",
      fr: "fr-CA",
      ja: "ja-JP",
      ko: "ko-KR",
      el: "el-GR",
      de: "de-AT",
    };

    for (const [english, expectedChinese] of messages) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "ar")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedChinese);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedChinese);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, regionalSubtags[locale]!)).toBe(
          localized,
        );
      }
    }
  });

  it("localizes dynamic ICU validation errors across all 8 locales while preserving argument names", () => {
    const suffix =
      "Keep the source argument names, value types and rich-text tags. Correct the translation or clear it to use the default. Reject an older incompatible draft and submit a corrected draft.";
    const zhGuidance =
      "请保留源消息的参数名称、值类型和富文本标签。请修正翻译或清空以使用默认文案。请拒绝旧的不兼容草稿并提交修正后的草稿。";

    const cases: ReadonlyArray<{
      raw: string;
      expectedZh: string;
      preservedTokens: readonly string[];
    }> = [
      {
        raw: `Invalid ICU syntax. Check placeholders and plural clauses. ${suffix}`,
        expectedZh: `ICU 语法无效。请检查占位符和复数分支。${zhGuidance}`,
        preservedTokens: ["ICU"],
      },
      {
        raw: `Missing: count, name. ${suffix}`,
        expectedZh: `缺少：count, name。${zhGuidance}`,
        preservedTokens: ["count, name"],
      },
      {
        raw: `Unexpected: extraTag. ${suffix}`,
        expectedZh: `多余：extraTag。${zhGuidance}`,
        preservedTokens: ["extraTag"],
      },
      {
        raw: `Changed value type: startsAt. ${suffix}`,
        expectedZh: `值类型已变更：startsAt。${zhGuidance}`,
        preservedTokens: ["startsAt"],
      },
      {
        raw: `Missing: count. Unexpected: total. Changed value type: date. ${suffix}`,
        expectedZh: `缺少：count。多余：total。值类型已变更：date。${zhGuidance}`,
        preservedTokens: ["count", "total", "date"],
      },
      {
        raw: `Missing: alpha. Changed value type: beta. ${suffix}`,
        expectedZh: `缺少：alpha。值类型已变更：beta。${zhGuidance}`,
        preservedTokens: ["alpha", "beta"],
      },
    ];

    for (const { raw, expectedZh, preservedTokens } of cases) {
      expect(localizeAccountError(raw, "en")).toBe(raw);
      expect(localizeAccountError(raw, "en-US")).toBe(raw);
      expect(localizeAccountError(raw, "ar")).toBe(raw);
      expect(localizeAccountError(raw, "zh")).toBe(expectedZh);
      expect(localizeAccountError(raw, "zh_CN")).toBe(expectedZh);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(raw, locale);
        expect(localized).not.toBe(raw);
        expect(localized).not.toContain("Keep the source argument names");
        expect(localized).not.toContain("Invalid ICU syntax");
        expect(localized).not.toContain("Missing:");
        expect(localized).not.toContain("Unexpected:");
        expect(localized).not.toContain("Changed value type:");
        for (const token of preservedTokens) {
          expect(localized).toContain(token);
        }
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(raw, `${locale}-XX`)).toBe(localized);
      }
    }
  });

  it("localizes all 21 remaining translation-review, authority, recovery, and crew errors across all 8 locales and regional subtags", () => {
    const messages: ReadonlyArray<[string, string]> = [
      [
        "Please check the translation draft decision.",
        "请核对翻译草稿的审核决定。",
      ],
      [
        "This draft changed or was already reviewed.",
        "此草稿已变更或已完成审核。",
      ],
      [
        "This stored translation is invalid. Reject it and submit a corrected draft.",
        "此已保存的翻译无效。请拒绝此草稿并提交修正后的草稿。",
      ],
      [
        "This older draft has no saved destination version. Reject it, reload the current text, and submit a new draft.",
        "此较早的草稿没有保存目标版本信息。请拒绝此草稿，重新加载当前文本后再提交新的草稿。",
      ],
      [
        "The destination text changed after this draft was submitted. Reject this draft, reload the current text, and submit a new draft.",
        "此草稿提交后，目标文本已发生变更。请拒绝此草稿，重新加载当前文本后再提交新的草稿。",
      ],
      ["Unknown content key.", "未知的内容键。"],
      ["Unknown translation target.", "未知的翻译目标。"],
      ["Unknown draft type.", "未知的草稿类型。"],
      [
        "The translation approval changed. Reload its current evidence.",
        "翻译审批记录已变更，请重新加载当前记录。",
      ],
      [
        "Review authority changed. Reload before reviewing this translation again.",
        "审核权限已变更，请重新加载后再审核此翻译。",
      ],
      [
        "Account access changed. Sign in again before reviewing translations.",
        "账号访问权限已变更，请重新登录后再审核翻译。",
      ],
      [
        "Your current role cannot review this translation decision.",
        "你当前的角色无法审核此翻译决定。",
      ],
      [
        "The requester no longer has active management access. Reject this request.",
        "申请人已不再拥有活跃的管理权限，请拒绝此申请。",
      ],
      [
        "Translation publication authority changed. Reload the current review.",
        "翻译发布权限已变更，请重新加载当前审核内容。",
      ],
      ["Translation access required.", "需要翻译权限。"],
      [
        "Your current role cannot apply this change.",
        "你当前的角色无法应用此更改。",
      ],
      [
        "Your current authority changed. Reload before editing this slot.",
        "你当前的权限已变更，请重新加载后再编辑此时间段。",
      ],
      [
        "You can only request changes to your own tutoring access.",
        "你只能针对自己的辅导伙伴权限提交变更申请。",
      ],
      [
        "Legacy undo has no complete consequence history. Use recovery preview or the database inspector for operator review.",
        "旧版撤销缺少完整的影响历史。请使用恢复预览或数据库记录工具供操作员审核。",
      ],
      ["The crew module is disabled.", "巡查队模块已停用。"],
      ["You may only access your own data.", "你只能访问自己的数据。"],
    ];

    const regionalSubtags: Record<string, string> = {
      zh: "zh-CN",
      es: "es-MX",
      fr: "fr-CA",
      ja: "ja-JP",
      ko: "ko-KR",
      el: "el-GR",
      de: "de-AT",
    };

    for (const [english, expectedChinese] of messages) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "ar")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedChinese);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedChinese);
      expect(localizeAccountError(english, "zh_CN")).toBe(expectedChinese);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized, `${locale}: ${english}`).not.toBe(english);
        expect(localized.trim().length, `${locale}: ${english}`).toBeGreaterThan(
          0,
        );
        expect(localizeAccountError(english, regionalSubtags[locale]!)).toBe(
          localized,
        );
      }
    }

    // Verify canonical crew glossary terms in crew module error across locales.
    expect(localizeAccountError("The crew module is disabled.", "ja")).toContain(
      "巡回班",
    );
    expect(localizeAccountError("The crew module is disabled.", "ko")).toContain(
      "순찰조",
    );
    expect(localizeAccountError("The crew module is disabled.", "de")).toContain(
      "Rundgang",
    );
  });

  it("uses canonical crew glossary terms for Active crew access required. across all 7 non-English locales", () => {
    const raw = "Active crew access required.";
    expect(localizeAccountError(raw, "en")).toBe(raw);
    expect(localizeAccountError(raw, "zh")).toContain("巡查");
    expect(localizeAccountError(raw, "es")).toMatch(/ronda/i);
    expect(localizeAccountError(raw, "es")).not.toMatch(/\bequipo\b/i);
    expect(localizeAccountError(raw, "fr")).toMatch(/ronde/i);
    expect(localizeAccountError(raw, "fr")).not.toMatch(/[eé]quipe/i);
    expect(localizeAccountError(raw, "de")).toContain("Rundgang");
    expect(localizeAccountError(raw, "de")).not.toMatch(/Team/i);
    expect(localizeAccountError(raw, "el")).toContain("περιπόλου");
    expect(localizeAccountError(raw, "el")).not.toContain("ομάδας");
    expect(localizeAccountError(raw, "ja")).toContain("巡回班");
    expect(localizeAccountError(raw, "ja")).not.toContain("巡回チーム");
    expect(localizeAccountError(raw, "ko")).toContain("순찰조");
    expect(localizeAccountError(raw, "ko")).not.toContain("순찰팀");
    for (const locale of NON_ENGLISH_LOCALES) {
      const localized = localizeAccountError(raw, locale);
      expect(localized, locale).not.toBe(raw);
      expect(localizeAccountError(raw, `${locale}-XX`)).toBe(localized);
    }
  });

  it("localizes all Zod validationSummary variants across all 7 non-English locales", () => {
    const variants = [
      "Please review the submitted values.",
      "Please correct the highlighted field: Custom schedule note.",
      "Please correct the highlighted field: Required.",
      "Please correct the highlighted fields: Invalid email; Choose recipients.",
      "Please correct the highlighted fields: Field A; Field B; Field C; 1 more issue.",
      "Please correct the highlighted fields: Field A; Field B; Field C; 2 more issue(s).",
      "Please correct the highlighted fields: Field A; Field B; Field C; 4 more issues.",
    ];

    for (const message of variants) {
      expect(localizeAccountError(message, "en")).toBe(message);
      expect(localizeAccountError(message, "en-US")).toBe(message);
      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(message, locale);
        expect(localized, `${locale}: ${message}`).not.toBe(message);
        expect(localized, `${locale}: ${message}`).not.toMatch(
          /^Please (?:review|correct)/,
        );
        expect(localized, `${locale}: ${message}`).not.toContain("more issue");
        expect(localizeAccountError(message, `${locale}-XX`)).toBe(localized);
      }
    }

    // Replaces unmapped English Zod details with localized generic fallback so mixed-language sentences never leak.
    expect(
      localizeAccountError(
        "Please correct the highlighted field: Custom schedule note.",
        "zh",
      ),
    ).toBe("请修正标记的字段：输入无效。");
    expect(
      localizeAccountError(
        "Please correct the highlighted field: Required.",
        "zh",
      ),
    ).toBe("请修正标记的字段：必填项。");
    expect(
      localizeAccountError(
        "Please correct the highlighted fields: Invalid email; Choose recipients.",
        "zh",
      ),
    ).toBe("请修正标记的字段：邮箱格式无效；请选择收件人。");
    expect(
      localizeAccountError(
        "Please correct the highlighted fields: Field A; Field B; Field C; 2 more issue(s).",
        "zh",
      ),
    ).toBe("请修正标记的字段：输入无效；另有 2 项问题。");
    expect(
      localizeAccountError(
        "Please correct the highlighted fields: Field A; Field B; Field C; 1 more issue.",
        "de",
      ),
    ).toBe(
      "Bitte korrigieren Sie die hervorgehobenen Felder: Ungültige Eingabe; 1 weiteres Problem.",
    );
  });

  it("uses canonical Greek chair wording for head interviewer decision error", () => {
    const localized = localizeAccountError(
      "Only the head interviewer can record the decision.",
      "el",
    );
    expect(localized).toContain("πρόεδρος");
    expect(localized).not.toContain("επικεφαλής");
  });

  it("localizes known errors and falls back on unmapped transport text in non-English locales", () => {
    expect(isEnglishErrorLocale("en")).toBe(true);
    expect(isEnglishErrorLocale("en-US")).toBe(true);
    expect(isEnglishErrorLocale("")).toBe(true);
    expect(isEnglishErrorLocale("zh-CN")).toBe(false);

    expect(localizeAccountErrorOrFallback("Offline", "en", "Load failed")).toBe(
      "Offline",
    );
    expect(
      localizeAccountErrorOrFallback("Offline", "en-GB", "Load failed"),
    ).toBe("Offline");
    expect(
      localizeAccountErrorOrFallback("Offline", "zh", "加载失败"),
    ).toBe("加载失败");
    expect(
      localizeAccountErrorOrFallback("Failed to fetch", "zh-CN", "加载失败"),
    ).toBe("无法连接到服务器，请检查网络后重试。");
    expect(
      localizeAccountErrorOrFallback("Failed to fetch", "en", "Load failed"),
    ).toBe("Could not reach the server. Check your connection and try again.");
    expect(
      localizeAccountError(
        'Unexpected token \'<\', "<!doctype "... is not valid JSON',
        "en",
      ),
    ).toBe("This service is temporarily unavailable. Try again in a moment.");
    expect(
      localizeAccountError(
        'Unexpected token \'<\', "<!doctype "... is not valid JSON',
        "zh",
      ),
    ).toBe("服务暂时不可用，请稍后重试。");
    expect(
      localizeAccountErrorOrFallback("  ", "en", "Load failed"),
    ).toBe("Load failed");
    expect(
      localizeAccountErrorOrFallback(
        "Current password is incorrect.",
        "zh",
        "操作失败",
      ),
    ).toBe("当前密码不正确。");

    // Idempotent on pre-localized pure-ASCII Latin and punctuation-bearing outputs.
    const dePassword = localizeAccountError(
      "Current password is incorrect.",
      "de",
    );
    expect(dePassword).toBe("Das aktuelle Passwort ist falsch.");
    expect(isKnownLocalizedAccountError(dePassword, "de")).toBe(true);
    expect(
      localizeAccountErrorOrFallback(dePassword, "de", "Aktion fehlgeschlagen"),
    ).toBe(dePassword);

    const frCode = localizeAccountError("That code is incorrect.", "fr");
    expect(
      localizeAccountErrorOrFallback(frCode, "fr", "Echec"),
    ).toBe(frCode);

    const zhPunctuation = localizeAccountError(
      "Enter a password of 1–1024 characters.",
      "zh",
    );
    expect(zhPunctuation).toContain("–");
    expect(
      localizeAccountErrorOrFallback(zhPunctuation, "zh", "操作失败"),
    ).toBe(zhPunctuation);

    const zhDynamic = localizeAccountError(
      "Too late to excuse — this meeting is within 15 minutes.",
      "zh",
    );
    expect(zhDynamic).toContain("——");
    expect(
      localizeAccountErrorOrFallback(zhDynamic, "zh", "操作失败"),
    ).toBe(zhDynamic);

    const deValidation = localizeAccountError(
      "Please correct the highlighted field: Required.",
      "de",
    );
    expect(
      localizeAccountErrorOrFallback(deValidation, "de", "Aktion fehlgeschlagen"),
    ).toBe(deValidation);
  });

  it("returns unknown messages unchanged in any locale", () => {
    for (const locale of LOCALES) {
      expect(localizeAccountError("Unexpected error.", locale)).toBe(
        "Unexpected error.",
      );
    }
  });

  it("localizes newly added tRPC codes, cleaned server errors, and humanized validation details across all bundled locales", () => {
    const rawCodes = [
      "BAD_REQUEST",
      "TOO_MANY_REQUESTS",
      "TIMEOUT",
      "INTERNAL_SERVER_ERROR",
      "SERVICE_UNAVAILABLE",
      "ROOM_UNAVAILABLE",
      "SOURCE_CHANGED",
      "SCHEDULE_CONFLICT",
      "GROUP_REVIEW_REQUIRED",
      "HISTORY_DELIVERY_COMMIT_REQUIRED",
    ] as const;

    for (const code of rawCodes) {
      const enText = localizeAccountError(code, "en");
      expect(enText).not.toBe(code);
      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(code, locale);
        expect(localized).not.toBe(code);
        expect(localized).not.toBe(enText);
        expect(localizeAccountError(localized, locale)).toBe(localized);
      }
    }

    const cleanedMessages = [
      "Signup links are temporarily unavailable. Contact the program team.",
      "Only Viewer accounts can be suspended.",
      "There is no active withdrawal request to cancel.",
      "This course group changed before review. Reload and try again.",
      "Tutor account ownership changed while your request was being processed. Refresh and try again.",
      "Review one exact decision for every potentially affected original record.",
      "Too many combine attempts. Wait fifteen minutes before trying again.",
      "This request's status changed. Reload and try again.",
      "This request is not currently flagged as invalid.",
      "This assignment changed. Reload the request and try again.",
      "Server is shutting down.",
      "Select a valid request.",
      "Select a valid pairing.",
      "Select a valid tutee.",
      "Select a valid meeting.",
    ] as const;

    for (const msg of cleanedMessages) {
      expect(localizeAccountError(msg, "en")).toBe(msg);
      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(msg, locale);
        expect(localized).not.toBe(msg);
        expect(localizeAccountError(localized, locale)).toBe(localized);
      }
    }

    expect(
      localizeAccountError(
        "Email delivery is unavailable; refusing to issue a step-up code.",
        "en",
      ),
    ).toBe("Email delivery is unavailable. Contact the program team.");

    const humanizedSummaries = [
      "Please correct the highlighted field: Invalid selection.",
      "Please correct the highlighted field: Invalid format.",
      "Please correct the highlighted field: Choose a valid option.",
      "Please correct the highlighted field: Enter a whole number.",
      "Please correct the highlighted field: Enter a valid number.",
      "Please correct the highlighted field: Enter a valid date and time.",
      "Please correct the highlighted field: Enter at least 5 characters.",
      "Please correct the highlighted field: Enter at most 200 characters.",
      "Please correct the highlighted field: Select at least one item.",
      "Please correct the highlighted field: Select at most 3 items.",
      "Please correct the highlighted field: Enter a value of at least 1.",
      "Please correct the highlighted field: Enter a value less than 10.",
    ] as const;

    for (const summary of humanizedSummaries) {
      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(summary, locale);
        expect(localized).not.toBe(summary);
        expect(localized).not.toMatch(/Enter at |Select at |Invalid |Choose a valid/);
        expect(localizeAccountError(localized, locale)).toBe(localized);
      }
    }
  });

  it("localizes signup contact options and tutoring notice conflict errors across all 7 non-English locales (#1303)", () => {
    const entries: ReadonlyArray<[string, string]> = [
      [
        "Contact options changed. Reload settings and try again.",
        "联系方式选项已变更，请重新加载设置后重试。",
      ],
      [
        "Custom contact methods must have a label.",
        "自定义联系方式必须填写名称。",
      ],
      [
        "Contact method IDs must be unique.",
        "联系方式 ID 不能重复。",
      ],
      [
        "The tutoring notice changed. Reload before reviewing.",
        "辅导通知已变更，请重新加载后再查看。",
      ],
      [
        "The tutoring notice changed. Reload before requesting review.",
        "辅导通知已变更，请重新加载后再申请审核。",
      ],
    ];

    for (const [english, expectedZh] of entries) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedZh);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedZh);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized, `${locale}: ${english}`).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, `${locale}-XX`)).toBe(localized);
        expect(localizeAccountError(localized, locale)).toBe(localized);
        expect(
          localizeAccountErrorOrFallback(localized, locale, "fallback"),
        ).toBe(localized);
      }
    }

    // Also localize inside server Zod validation summaries.
    expect(
      localizeAccountError(
        "Please correct the highlighted field: Custom contact methods must have a label.",
        "zh",
      ),
    ).toBe("请修正标记的字段：自定义联系方式必须填写名称。");
    expect(
      localizeAccountError(
        "Please correct the highlighted field: Contact method IDs must be unique.",
        "zh",
      ),
    ).toBe("请修正标记的字段：联系方式 ID 不能重复。");
  });

  it("localizes every tutee-excuse TRPCError across all 7 non-English locales without falling back to Could not load sessions (#1364)", () => {
    const fallback = "Could not load sessions.";
    const excuseErrors: ReadonlyArray<[string, string]> = [
      [
        "This account cannot update session absences.",
        "此账号无法更新辅导场次的请假状态。",
      ],
      [
        "Only active tutees can view absence excuse standing.",
        "仅活跃的学习伙伴可以查看请假缺席记录与状态。",
      ],
      [
        "Enter a brief reason for your absence.",
        "请简要说明你的缺席原因。",
      ],
      [
        "Only active tutees can excuse a scheduled session.",
        "仅活跃的学习伙伴可以为已排期的辅导场次请假。",
      ],
      ["Scheduled session not found.", "未找到该已排期的辅导场次。"],
      [
        "This session is no longer scheduled.",
        "该辅导场次已不再处于排期状态。",
      ],
      [
        "Attendance has already been recorded for this session.",
        "该辅导场次已记录考勤。",
      ],
      [
        "You are not scheduled for this session.",
        "你未安排参加此辅导场次。",
      ],
      [
        "Your tutor already reviewed an excuse request for this session.",
        "你的辅导伙伴已审核过此场次的请假申请。",
      ],
      [
        "Only active tutees can cancel an absence excuse.",
        "仅活跃的学习伙伴可以取消请假。",
      ],
      [
        "An excuse cannot be cancelled after the session has started.",
        "辅导场次开始后，无法取消请假。",
      ],
      [
        "This excuse has already been decided and cannot be cancelled.",
        "此请假申请已有审核结果，无法取消。",
      ],
      ["Active tutor access is required.", "需要活跃的辅导伙伴权限。"],
      ["Excuse request not found.", "未找到该请假申请。"],
      [
        "Only the assigned active tutor can review this excuse request.",
        "仅该场次分配的活跃辅导伙伴可以审核此请假申请。",
      ],
      [
        "This excuse request is no longer pending review.",
        "此请假申请已不再处于待审核状态。",
      ],
    ];

    for (const [english, expectedZh] of excuseErrors) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(
        localizeAccountErrorOrFallback(english, "en", fallback),
      ).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedZh);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedZh);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized, `${locale}: ${english}`).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, `${locale}-XX`)).toBe(localized);
        expect(
          localizeAccountErrorOrFallback(english, locale, fallback),
          `${locale}: must not fall back for ${english}`,
        ).toBe(localized);
        expect(
          localizeAccountErrorOrFallback(english, locale, fallback),
        ).not.toBe(fallback);
        expect(
          localizeAccountErrorOrFallback(localized, locale, fallback),
        ).toBe(localized);
      }
    }
  });

  it("localizes timing-settings, attendance-correction, and tutor attendance errors across all 7 non-English locales (#1365)", () => {
    const entries: ReadonlyArray<[string, string]> = [
      // Explicitly cited in #1365
      [
        "Time interval settings changed. Reload and try again.",
        "时间间隔设置已变更，请重新加载后重试。",
      ],
      [
        "Attendance changed. Reload before correcting it.",
        "考勤记录已变更，请重新加载后再更正。",
      ],
      [
        "Include each recorded tutee exactly once.",
        "每位已记录的学习伙伴只能且必须包含一次。",
      ],
      [
        "Give a reason for the tutor absence.",
        "请填写辅导伙伴的缺席原因。",
      ],
      [
        "Attendance cannot be submitted for an unscheduled session.",
        "无法为未排期的辅导场次提交考勤。",
      ],
      // Sibling unlocalized errors in corrections/attendance.ts and routers/tutor.ts submitAttendance
      ["Explain the correction.", "请说明更正原因。"],
      ["Give a tutor absence reason.", "请填写辅导伙伴缺席原因。"],
      [
        "Give each excused absence a reason.",
        "请为每项请假缺席填写原因。",
      ],
      [
        "Complete all five ratings for a held session.",
        "已开展的辅导场次必须完成全部五项评分。",
      ],
      [
        "This correction overlaps another saved attendance block for the tutor.",
        "此更正与该辅导伙伴另一条已保存的考勤时段重叠。",
      ],
      ["Comments are required", "请填写备注说明。"],
      ["Add a reason for each card", "请为每张记录卡填写原因。"],
      [
        "Use the dated session version, actual times and attendance outcome. Scheduling provenance is automatic.",
        "请使用该日期辅导场次的版本、实际时间与考勤结果。排期来源会自动关联。",
      ],
      [
        "Excused absences must be submitted by the tutee on a scheduled session.",
        "请假缺席必须由学习伙伴在已排期的辅导场次上提交。",
      ],
      [
        "This assignment was transferred. Open its current execution assignment before changing it.",
        "该配对分配已转移。请先打开当前生效的配对分配再进行修改。",
      ],
      [
        "Excused absences must be submitted by the tutee before attendance is recorded.",
        "请假缺席必须在记录考勤前由学习伙伴提交。",
      ],
      [
        "This tutee's absence is already excused. Keep it as Excused Absent or mark Present if they attended.",
        "该学习伙伴的缺席已获准请假。请保持为「请假缺席」，或在其实际到场时标记为「出席」。",
      ],
      // api/routers/home.ts setLayout validation (#1381)
      ["Custom page not found.", "未找到该自定义页面。"],
      [
        "One or more referenced images no longer exist. Reload and choose an existing image.",
        "引用的图片中有一张或多张已不存在，请重新加载并选择现有图片。",
      ],
    ];

    for (const [english, expectedZh] of entries) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedZh);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedZh);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized, `${locale}: ${english}`).not.toBe(english);
        expect(localized.trim().length).toBeGreaterThan(0);
        expect(localizeAccountError(english, `${locale}-XX`)).toBe(localized);
        expect(localizeAccountError(localized, locale)).toBe(localized);
        expect(
          localizeAccountErrorOrFallback(english, locale, "fallback"),
        ).toBe(localized);
        expect(
          localizeAccountErrorOrFallback(localized, locale, "fallback"),
        ).toBe(localized);
      }
    }

    // Verify Zod validation summaries localize embedded field error messages cleanly.
    expect(
      localizeAccountError(
        "Please correct the highlighted field: Give a reason for the tutor absence.",
        "zh",
      ),
    ).toBe("请修正标记的字段：请填写辅导伙伴的缺席原因。");
    expect(
      localizeAccountError(
        "Please correct the highlighted field: Explain the correction.",
        "zh",
      ),
    ).toBe("请修正标记的字段：请说明更正原因。");
    expect(
      localizeAccountError(
        "Please correct the highlighted field: Comments are required.",
        "zh",
      ),
    ).toBe("请修正标记的字段：请填写备注说明。");
  });

  it("maintains full 7-non-English-locale parity across every ACCOUNT_ERROR_CATALOG entry", () => {
    expect([...SUPPORTED_ACCOUNT_ERROR_LOCALES].sort()).toEqual(
      [...NON_ENGLISH_LOCALES].sort(),
    );

    for (const [key, entry] of Object.entries(ACCOUNT_ERROR_CATALOG)) {
      for (const locale of SUPPORTED_ACCOUNT_ERROR_LOCALES) {
        const value = entry[locale];
        expect(value, `${locale}: ${key}`).toBeTypeOf("string");
        expect(value.trim().length, `${locale}: ${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("localizes every public-signup, participant/account, interview, and CMS/i18n CAS server error across all 8 locales (#1436)", () => {
    const routerBackedEntries: ReadonlyArray<{
      source: string;
      english: string;
      zh: string;
    }> = [
      // api/routers/viewer.ts
      {
        source: "api/routers/viewer.ts",
        english: "Viewer registration is currently closed.",
        zh: "观察员注册当前已关闭。",
      },
      {
        source: "api/routers/viewer.ts",
        english:
          "Email verification is temporarily unavailable. Contact the program team.",
        zh: "邮箱验证服务暂不可用，请联系项目团队。",
      },
      {
        source: "api/routers/viewer.ts",
        english: "That verification code is invalid or has expired.",
        zh: "该验证码无效或已过期。",
      },
      // tutors/application-submission.ts (via application.ts)
      {
        source: "tutors/application-submission.ts",
        english:
          "Tutor recruitment is currently closed. You can still preview the form.",
        zh: "辅导伙伴招募当前已关闭，你仍可预览表单。",
      },
      {
        source: "tutors/application-submission.ts",
        english: "The team must publish the tutor policy before signup opens.",
        zh: "团队必须先发布辅导伙伴协议，才能开放报名。",
      },
      {
        source: "tutors/application-submission.ts",
        english: "The policy changed. Reload and accept the current policy.",
        zh: "协议已变更，请重新加载并同意当前协议。",
      },
      {
        source: "tutors/application-submission.ts",
        english:
          "Tell us how to reach you. Reload the form if settings changed.",
        zh: "请填写你的联系方式。如果表单设置已变更，请重新加载表单。",
      },
      {
        source: "tutors/application-submission.ts",
        english:
          "Complete required subject selections. Reload the form if settings changed.",
        zh: "请完成必填的科目选择。如果表单设置已变更，请重新加载表单。",
      },
      {
        source: "tutors/application-submission.ts",
        english: "Duplicate subject selected.",
        zh: "选择了重复的科目。",
      },
      {
        source: "tutors/application-submission.ts",
        english: "Invalid subject selection.",
        zh: "所选科目无效。",
      },
      {
        source: "tutors/application-submission.ts",
        english:
          "Complete required qualification answers. Reload the form if settings changed.",
        zh: "请完成必填的辅导资格说明。如果表单设置已变更，请重新加载表单。",
      },
      {
        source: "tutors/application-submission.ts",
        english:
          "Tutoring access is currently restricted. Ask Head to review your account.",
        zh: "你的辅导伙伴权限当前受限，请联系负责人审核你的账号。",
      },
      {
        source: "tutors/application-submission.ts",
        english:
          "You are already an active tutor. Request additional subjects from your dashboard.",
        zh: "你已经是活跃的辅导伙伴，请前往仪表板申请新增辅导科目。",
      },
      // api/routers/registration.ts
      {
        source: "api/routers/registration.ts",
        english:
          "Email verification is temporarily unavailable. Contact the program team.",
        zh: "邮箱验证服务暂不可用，请联系项目团队。",
      },
      {
        source: "api/routers/registration.ts",
        english: "This registration code changed. Please try again.",
        zh: "此注册码已变更，请重试。",
      },
      {
        source: "api/routers/registration.ts",
        english: "Verify your email before finishing.",
        zh: "完成前请先验证你的邮箱。",
      },
      {
        source: "api/routers/registration.ts",
        english: "This code is tied to a different email address.",
        zh: "此注册码已绑定其他邮箱地址。",
      },
      {
        source: "api/routers/registration.ts",
        english: "That code expired. Request a new one.",
        zh: "验证码已过期，请重新获取。",
      },
      {
        source: "api/routers/registration.ts",
        english: "Send yourself a verification code first.",
        zh: "请先向自己发送验证码。",
      },
      // account/profile.ts (via account.ts)
      {
        source: "account/profile.ts",
        english:
          "Too many membership requests. Please wait before trying again.",
        zh: "成员身份申请次数过多，请稍候再试。",
      },
      // api/routers/departure.ts
      {
        source: "api/routers/departure.ts",
        english: "Viewer accounts cannot submit school departure requests.",
        zh: "观察员账号无法提交离校申请。",
      },
      {
        source: "api/routers/departure.ts",
        english: "Too many departure requests. Try again later.",
        zh: "离校申请次数过多，请稍后再试。",
      },
      // tutors/interview-actions.ts (via tutor.ts)
      {
        source: "tutors/interview-actions.ts",
        english:
          "This interview changed since you loaded it. Reload and try again.",
        zh: "此面试信息自加载以来已变更，请重新加载后重试。",
      },
      {
        source: "tutors/interview-actions.ts",
        english:
          "Only subjects requested on this application can be confirmed during interview approval.",
        zh: "面试批准时仅可确认此申请中所申请的科目。",
      },
      // api/routers/qualification-application.ts
      {
        source: "api/routers/qualification-application.ts",
        english: "Select at least one actual interview attendee.",
        zh: "请至少选择一位实际参加面试的成员。",
      },
      {
        source: "api/routers/qualification-application.ts",
        english:
          "Retained service requires approval and the recorded completion evidence.",
        zh: "保留已记录的服务时数需要批准申请并附带已记录的完成证明。",
      },
      // home/manage-content.ts, home/manage-pages-sections.ts, api/routers/home.ts
      {
        source: "home/manage-content.ts",
        english: "This news post changed. Reload before saving.",
        zh: "此项目动态已变更，保存前请先重新加载。",
      },
      {
        source: "home/manage-pages-sections.ts",
        english: "This landing section changed. Reload before saving.",
        zh: "此首页板块已变更，保存前请先重新加载。",
      },
      {
        source: "home/manage-pages-sections.ts",
        english: "Landing sections changed. Reload before reordering.",
        zh: "首页板块已变更，重新排序前请先重新加载。",
      },
      {
        source: "home/manage-pages-sections.ts",
        english: "The page layout changed. Reload before saving.",
        zh: "页面布局已变更，保存前请先重新加载。",
      },
      {
        source: "home/manage-pages-sections.ts",
        english: "This custom page changed. Reload before saving.",
        zh: "此自定义页面已变更，保存前请先重新加载。",
      },
      {
        source: "home/manage-pages-sections.ts",
        english: "Custom pages changed. Reload before reordering.",
        zh: "自定义页面已变更，重新排序前请先重新加载。",
      },
      {
        source: "api/routers/home.ts",
        english: "Use lowercase letters, numbers and hyphens.",
        zh: "请仅使用小写字母、数字和连字符。",
      },
      // api/routers/i18n.ts
      {
        source: "api/routers/i18n.ts",
        english: "Language visibility changed. Reload and try again.",
        zh: "语言可见性已变更，请重新加载后重试。",
      },
      {
        source: "api/routers/i18n.ts",
        english: "Languages changed. Reload before reordering.",
        zh: "语言列表已变更，重新排序前请先重新加载。",
      },
      {
        source: "api/routers/i18n.ts",
        english: "Duplicate language code.",
        zh: "语言代码重复。",
      },
      // interviews/management.ts (via interview-management.ts)
      {
        source: "interviews/management.ts",
        english:
          "Your current management authority changed. Reload before correcting interview service.",
        zh: "你当前的管理权限已变更，更正面试服务时数前请先重新加载。",
      },
      {
        source: "interviews/management.ts",
        english:
          "A recalled request cannot receive interview completion or credit.",
        zh: "已撤回的申请无法记录面试完成信息或服务时数。",
      },
    ];

    const serverSourceCache = new Map<string, string>();
    const readServerSource = (relativePath: string): string => {
      const cached = serverSourceCache.get(relativePath);
      if (cached !== undefined) return cached;
      const source = readFileSync(
        new URL(`../server/${relativePath}`, import.meta.url),
        "utf8",
      );
      serverSourceCache.set(relativePath, source);
      return source;
    };

    const zhGlossaryForbidden =
      /您|账户|载入|服务时长|巡视|结对|导师|辅导员|学员|授课|在职|\bHEAD\b/;

    for (const { source, english, zh: expectedZh } of routerBackedEntries) {
      // Every entry must match the exact literal present in its owning server source.
      expect(
        readServerSource(source),
        `${source} contains "${english}"`,
      ).toContain(JSON.stringify(english));
      expect(Object.hasOwn(ACCOUNT_ERROR_CATALOG, english), english).toBe(true);
      expect(expectedZh, `zh glossary: ${english}`).not.toMatch(
        zhGlossaryForbidden,
      );

      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "en-US")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedZh);
      expect(localizeAccountError(english, "zh-CN")).toBe(expectedZh);

      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized, `${locale}: ${english}`).not.toBe(english);
        expect(localized.trim().length, `${locale}: ${english}`).toBeGreaterThan(
          0,
        );
        expect(localizeAccountError(english, `${locale}-XX`)).toBe(localized);
        expect(localizeAccountError(localized, locale)).toBe(localized);
        expect(isKnownLocalizedAccountError(localized, locale)).toBe(true);
        expect(
          localizeAccountErrorOrFallback(english, locale, "fallback"),
          `${locale}: no fallback for ${english}`,
        ).toBe(localized);
        expect(
          localizeAccountErrorOrFallback(localized, locale, "fallback"),
        ).toBe(localized);
      }
    }

    // Verify Zod validation summaries wrapping qualification-application.ts and home.ts issues localize cleanly.
    const zodWrappedCases: ReadonlyArray<[string, string]> = [
      [
        "Please correct the highlighted field: Select at least one actual interview attendee..",
        "请修正标记的字段：请至少选择一位实际参加面试的成员。",
      ],
      [
        "Please correct the highlighted field: Select at least one actual interview attendee.",
        "请修正标记的字段：请至少选择一位实际参加面试的成员。",
      ],
      [
        "Please correct the highlighted field: Retained service requires approval and the recorded completion evidence..",
        "请修正标记的字段：保留已记录的服务时数需要批准申请并附带已记录的完成证明。",
      ],
      [
        "Please correct the highlighted fields: Select at least one actual interview attendee.; Retained service requires approval and the recorded completion evidence..",
        "请修正标记的字段：请至少选择一位实际参加面试的成员；保留已记录的服务时数需要批准申请并附带已记录的完成证明。",
      ],
      [
        "Please correct the highlighted field: Use lowercase letters, numbers and hyphens..",
        "请修正标记的字段：请仅使用小写字母、数字和连字符。",
      ],
    ];
    for (const [summary, expectedZh] of zodWrappedCases) {
      expect(localizeAccountError(summary, "zh")).toBe(expectedZh);
      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(summary, locale);
        expect(localized, `${locale}: ${summary}`).not.toBe(summary);
        expect(localized, `${locale}: ${summary}`).not.toContain(
          "Select at least one actual",
        );
        expect(localized, `${locale}: ${summary}`).not.toContain(
          "Retained service requires",
        );
        expect(localized, `${locale}: ${summary}`).not.toContain(
          "Use lowercase letters",
        );
        expect(isKnownLocalizedAccountError(localized, locale)).toBe(true);
        expect(
          localizeAccountErrorOrFallback(localized, locale, "fallback"),
        ).toBe(localized);
      }
    }
  });

  it("localizes participant & staff TRPCError catalog additions across all 7 non-English locales, enforces 字段 terminology, and exposes localizeClientError", () => {
    const newEntries: ReadonlyArray<[string, string]> = [
      [
        "This account cannot complete profile requirements right now.",
        "此账号当前无法完成资料填写要求。",
      ],
      [
        "This account already has a username. Reload to continue.",
        "此账号已有用户名，请重新加载以继续。",
      ],
      ["Select at least one available time slot.", "请至少选择一个可用时间段。"],
      [
        "Complete all required profile fields before continuing.",
        "请先完成所有必填的个人资料字段再继续。",
      ],
      [
        "Multiple current requests need staff review before replacement.",
        "当前存在多条申请，替换前需由管理团队审核。",
      ],
      [
        "The policy changed. Read the current policy before submitting.",
        "协议已变更，提交前请先阅读当前协议。",
      ],
      ["Complete the current required signup fields.", "请填写当前必填的报名字段。"],
      [
        "Keep at least one active subject on your request, or apply to leave this quarter.",
        "请在申请中至少保留一个活跃科目，或申请退出本学期。",
      ],
      [
        "This learner is no longer scheduled for this session.",
        "该学习伙伴已不再安排于本次辅导场次。",
      ],
      [
        "This learner is no longer active in the program.",
        "该学习伙伴已不再是项目的活跃成员。",
      ],
      [
        "This learner is no longer eligible for this session.",
        "该学习伙伴已不再符合参加本次辅导场次的资格。",
      ],
      [
        "Only Admin or Head may decide crew participation.",
        "仅管理员或负责人可决定巡查队参与资格。",
      ],
      ["This application is already decided.", "该申请已作出决定。"],
      ["You are already an active Crew member.", "你已经是活跃的巡查成员。"],
      ["Request Crew reentry from your account.", "请从你的账号页面申请重新加入巡查队。"],
      [
        "Your Crew application is already approved. Refresh to activate your Crew access.",
        "你的巡查队申请已获批准，请刷新页面以启用巡查队权限。",
      ],
      [
        "Review the imported attendance warning before changing this slot.",
        "修改此时间段前，请先查看导入考勤的警告提示。",
      ],
      ["This account is no longer active.", "此账号已不再活跃。"],
      ["Patrol author account not found.", "未找到该巡查记录的提交人账号。"],
      [
        "Only Admin or Head may issue management invitations.",
        "仅管理员或负责人可发放管理邀请。",
      ],
      [
        "Management invitations cannot grant participation.",
        "管理邀请不能直接授予参与身份。",
      ],
      ["Choose a password to finish account setup.", "请设置密码以完成账号创建。"],
      [
        "Your credentials changed. Sign in again before requesting a code.",
        "你的登录凭据已变更，请重新登录后再获取验证码。",
      ],
      [
        "This dated session's active subjects changed. Reload the session before submitting attendance.",
        "本次辅导场次的活跃科目已变更，提交考勤前请先重新加载该场次。",
      ],
      [
        "This disciplinary card changed while reviewing the appeal. Refresh the page.",
        "审核申诉期间该纪律记录卡已变更，请刷新页面。",
      ],
    ];

    // Guard against regressions to legacy 栏位 terminology in Chinese catalog entries.
    for (const [key, entry] of Object.entries(ACCOUNT_ERROR_CATALOG)) {
      expect(entry.zh, `catalog zh should use 字段 instead of 栏位: ${key}`).not.toContain(
        "栏位",
      );
    }

    for (const [english, expectedZh] of newEntries) {
      expect(localizeAccountError(english, "en")).toBe(english);
      expect(localizeAccountError(english, "zh")).toBe(expectedZh);
      for (const locale of NON_ENGLISH_LOCALES) {
        const localized = localizeAccountError(english, locale);
        expect(localized, `${locale}: ${english}`).not.toBe(english);
        expect(localized.trim().length, `${locale}: ${english}`).toBeGreaterThan(
          0,
        );
        expect(localizeClientError(english, locale, "fallback")).toBe(localized);
        expect(localizeClientError(localized, locale, "fallback")).toBe(localized);
      }
    }

    // localizeClientError falls back to localized tRPC data.code or generic fallback in non-English locales.
    expect(
      localizeClientError(
        { message: "Unmapped English failure", data: { code: "CONFLICT" } },
        "zh",
        "操作失败",
      ),
    ).toBe("此记录自加载以来已变更，请刷新后重试。");
    expect(
      localizeClientError(
        { message: "Unmapped English failure" },
        "zh",
        "操作失败",
      ),
    ).toBe("操作失败");
    expect(
      localizeClientError(
        { message: "Unmapped English failure" },
        "en",
        "Action failed",
      ),
    ).toBe("Unmapped English failure");
  });

  it("keeps every EN_ACCOUNT_ERRORS key backed by ACCOUNT_ERROR_CATALOG", () => {
    const enKeys = Object.keys(EN_ACCOUNT_ERRORS);
    expect(enKeys.length).toBeGreaterThan(0);
    for (const key of enKeys) {
      expect(
        Object.hasOwn(ACCOUNT_ERROR_CATALOG, key),
        `Missing ACCOUNT_ERROR_CATALOG entry for EN_ACCOUNT_ERRORS key: ${key}`,
      ).toBe(true);
    }
  });

  it("returns the localized fallback instead of leaking English when the target locale error table is unhydrated", () => {
    const registry = getAccountErrorRegistry();
    const savedZh = registry.zh;
    try {
      delete registry.zh;
      expect(
        localizeAccountErrorOrFallback("UNAUTHORIZED", "zh", "请稍后再试"),
      ).toBe("请稍后再试");
      expect(
        localizeClientError(
          { message: "UNAUTHORIZED", data: { code: "UNAUTHORIZED" } },
          "zh",
          "请稍后再试",
        ),
      ).toBe("请稍后再试");
      expect(
        localizeClientError(
          { message: "Unmapped English error", data: { code: "CONFLICT" } },
          "zh",
          "请稍后再试",
        ),
      ).toBe("请稍后再试");
      expect(
        localizeAccountErrorOrFallback("UNAUTHORIZED", "en", "Try again later"),
      ).toBe("Sign in again to continue.");
    } finally {
      if (savedZh !== undefined) {
        registry.zh = savedZh;
      }
    }

    expect(
      localizeAccountErrorOrFallback("UNAUTHORIZED", "zh", "请稍后再试"),
    ).toBe("请重新登录以继续。");
    expect(
      localizeClientError(
        { message: "UNAUTHORIZED", data: { code: "UNAUTHORIZED" } },
        "zh",
        "请稍后再试",
      ),
    ).toBe("请重新登录以继续。");

    // Custom non-bundled non-English locales also fall back to the caller's
    // localized fallback instead of leaking EN_ACCOUNT_ERRORS.
    expect(
      localizeAccountErrorOrFallback("UNAUTHORIZED", "pt", "Tente novamente"),
    ).toBe("Tente novamente");
    expect(
      localizeClientError(
        { message: "UNAUTHORIZED", data: { code: "UNAUTHORIZED" } },
        "pt",
        "Tente novamente",
      ),
    ).toBe("Tente novamente");
  });
});
