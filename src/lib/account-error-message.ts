import {
  isAbortErrorMessage,
  isBrowserTransportNetworkMessage,
  isUpstreamParseErrorMessage,
} from "./transport-error";

/**
 * Client-safe account error localizer.
 *
 * Heavy multi-locale static dictionaries live in `src/server/i18n/account-error-catalog.ts`
 * and are served per active locale through the cached `/api/i18n/bundle/<locale>/...`
 * script onto `globalThis.__SHBS_ACCOUNT_ERRORS__` (0 bytes for English), keeping
 * ~330 KB of 7-language error strings out of every client JS chunk.
 */
type LocalizedErrorLocale = "zh" | "es" | "fr" | "ja" | "ko" | "el" | "de";
type AccountErrorEntry = Record<LocalizedErrorLocale, string> & {
  en?: string;
};

type AccountErrorRegistryGlobal = typeof globalThis & {
  __SHBS_ACCOUNT_ERRORS__?: Record<string, Record<string, string>>;
};

export function getAccountErrorRegistry(): Record<
  string,
  Record<string, string>
> {
  const g = globalThis as AccountErrorRegistryGlobal;
  g.__SHBS_ACCOUNT_ERRORS__ ??= {};
  return g.__SHBS_ACCOUNT_ERRORS__;
}

function getLocaleErrorTable(locale: string): Record<string, string> | undefined {
  const registry = (globalThis as AccountErrorRegistryGlobal)
    .__SHBS_ACCOUNT_ERRORS__;
  if (!registry || !Object.hasOwn(registry, locale)) return undefined;
  return registry[locale];
}

/** Friendly English overrides for raw tRPC codes and internal sentinel strings. */
export const EN_ACCOUNT_ERRORS: Readonly<Record<string, string>> = {
  "Email delivery is unavailable; refusing to issue a step-up code.": "Email delivery is unavailable. Contact the program team.",
  "UNAUTHORIZED": "Sign in again to continue.",
  "FORBIDDEN": "You don't have permission to do this.",
  "NOT_FOUND": "This record is no longer available.",
  "SIGNUP_RETRY": "Too many attempts. Wait a moment and try again.",
  "CONFLICT": "This record changed since you loaded it. Refresh and try again.",
  "PRECONDITION_FAILED": "This action is no longer available for the current record. Refresh and try again.",
  "BAD_REQUEST": "Check the entered details and try again.",
  "TOO_MANY_REQUESTS": "Too many requests in a short time. Wait a moment and try again.",
  "TIMEOUT": "The request timed out. Check your connection and try again.",
  "INTERNAL_SERVER_ERROR": "We could not complete that request. Try again in a moment.",
  "SERVICE_UNAVAILABLE": "This service is temporarily unavailable. Try again in a moment.",
  "ROOM_UNAVAILABLE": "No room is available for that time. Choose another time or room.",
  "SOURCE_CHANGED": "This record changed while you were reviewing it. Reload and review the latest state.",
  "SCHEDULE_CONFLICT": "That time conflicts with another tutoring or room schedule. Choose another time.",
  "GROUP_REVIEW_REQUIRED": "Complete the current participation review before continuing.",
  "HISTORY_DELIVERY_COMMIT_REQUIRED": "The invitation could not be sent right now. Reload and try again.",
  "SIGNUP_EDIT_CLOSED": "Changes are closed for this request or enrollment period.",
  "SIGNUP_RETRY_CHANGED": "This submission no longer matches the original request. Return to editing and submit again.",
  "SIGNUP_ASSIGNMENT_UNKNOWN": "An assigned subject on this request could not be verified. Contact the program team for help.",
  "SIGNUP_ASSIGNED_SUBJECT_LOCKED": "Keep every subject that already has an active assignment.",
  "SIGNUP_PERIOD_CHANGED": "The enrollment period changed while you were completing the form. Reload to review the current period before submitting.",
  "SIGNUP_INTENT_STALE": "This request changed before confirmation finished. Reload and start again from the latest version.",
  "NAME_FIELD_POLICY_CHANGED": "Name field policy changed. Reload settings and try again."
};

const COMPLETE_REQUIRED_FIELDS_PREFIX = "Complete required fields: ";
const COMPLETE_REQUIRED_FIELDS_ERROR: AccountErrorEntry = {
  en: "Complete the required signup fields.",
  zh: "请填写所有必填的报名信息。",
  es: "Completa los campos obligatorios de inscripción.",
  fr: "Remplissez les champs d'inscription obligatoires.",
  ja: "必須の申込項目をすべて入力してください。",
  ko: "필수 신청 항목을 모두 입력해 주세요.",
  el: "Συμπληρώστε τα απαιτούμενα πεδία εγγραφής.",
  de: "Füllen Sie die erforderlichen Anmeldefelder aus.",
};

const TRANSPORT_NETWORK_ERROR: AccountErrorEntry = {
  en: "Could not reach the server. Check your connection and try again.",
  zh: "无法连接到服务器，请检查网络后重试。",
  es: "No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.",
  fr: "Impossible de joindre le serveur. Vérifiez votre connexion puis réessayez.",
  ja: "サーバーに接続できませんでした。接続を確認してもう一度試してください。",
  ko: "서버에 연결할 수 없습니다. 연결을 확인하고 다시 시도하세요.",
  el: "Αδυναμία σύνδεσης με τον διακομιστή. Ελέγξτε τη σύνδεσή σας και δοκιμάστε ξανά.",
  de: "Server nicht erreichbar. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.",
};

const UPSTREAM_UNAVAILABLE_ERROR: AccountErrorEntry = {
  en: "This service is temporarily unavailable. Try again in a moment.",
  zh: "服务暂时不可用，请稍后重试。",
  es: "Este servicio no está disponible temporalmente. Inténtalo de nuevo en un momento.",
  fr: "Ce service est temporairement indisponible. Réessayez dans un instant.",
  ja: "このサービスは一時的に利用できません。しばらくしてからもう一度お試しください。",
  ko: "서비스를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도하세요.",
  el: "Αυτή η υπηρεσία δεν είναι προσωρινά διαθέσιμη. Προσπαθήστε ξανά σε λίγο.",
  de: "Dieser Dienst ist vorübergehend nicht verfügbar. Versuchen Sie es in einem Moment erneut.",
};

interface IcuValidationCopy {
  invalidSyntax: string;
  missing: string;
  unexpected: string;
  changed: string;
  guidance: string;
  joiner: string;
}

const ICU_VALIDATION_COPY: Record<LocalizedErrorLocale, IcuValidationCopy> = {
  zh: {
    invalidSyntax: "ICU 语法无效。请检查占位符和复数分支。",
    missing: "缺少：{names}。",
    unexpected: "多余：{names}。",
    changed: "值类型已变更：{names}。",
    guidance:
      "请保留源消息的参数名称、值类型和富文本标签。请修正翻译或清空以使用默认文案。请拒绝旧的不兼容草稿并提交修正后的草稿。",
    joiner: "",
  },
  es: {
    invalidSyntax:
      "Sintaxis ICU no válida. Revisa los marcadores de posición y las cláusulas de plural.",
    missing: "Faltan: {names}.",
    unexpected: "Inesperados: {names}.",
    changed: "Tipo de valor cambiado: {names}.",
    guidance:
      "Conserva los nombres de argumentos, tipos de valor y etiquetas de texto enriquecido del original. Corrige la traducción o bórrala para usar el valor predeterminado. Rechaza un borrador anterior incompatible y envía un borrador corregido.",
    joiner: " ",
  },
  fr: {
    invalidSyntax:
      "Syntaxe ICU invalide. Vérifiez les paramètres et les clauses de pluriel.",
    missing: "Manquants : {names}.",
    unexpected: "Inattendus : {names}.",
    changed: "Type de valeur modifié : {names}.",
    guidance:
      "Conservez les noms d'arguments, les types de valeurs et les balises de texte enrichi de la source. Corrigez la traduction ou effacez-la pour utiliser la valeur par défaut. Rejetez un brouillon antérieur incompatible et soumettez un brouillon corrigé.",
    joiner: " ",
  },
  ja: {
    invalidSyntax:
      "ICU 構文が無効です。プレースホルダーと複数形句を確認してください。",
    missing: "不足：{names}。",
    unexpected: "予期しない項目：{names}。",
    changed: "値の型が変更されています：{names}。",
    guidance:
      "元の引数名、値の型、リッチテキストタグは変更しないでください。翻訳を修正するか、空にして既定値を使用してください。古い非互換の下書きは却下し、修正した下書きを送信してください。",
    joiner: "",
  },
  ko: {
    invalidSyntax:
      "ICU 구문이 올바르지 않습니다. 자리 표시자와 복수형 구문을 확인하세요.",
    missing: "누락됨: {names}.",
    unexpected: "예상치 못한 항목: {names}.",
    changed: "값 유형 변경됨: {names}.",
    guidance:
      "원본의 인수 이름, 값 유형 및 서식 태그를 그대로 유지하세요. 번역을 수정하거나 비워서 기본값을 사용하세요. 호환되지 않는 이전 초안은 반려하고 수정된 초안을 제출하세요.",
    joiner: " ",
  },
  el: {
    invalidSyntax:
      "Μη έγκυρη σύνταξη ICU. Ελέγξτε τα σύμβολα κράτησης θέσης και τις προτάσεις πληθυντικού.",
    missing: "Λείπουν: {names}.",
    unexpected: "Μη αναμενόμενα: {names}.",
    changed: "Αλλαγμένος τύπος τιμής: {names}.",
    guidance:
      "Διατηρήστε τα ονόματα ορισμάτων, τους τύπους τιμών και τις ετικέτες εμπλουτισμένου κειμένου της πηγής. Διορθώστε τη μετάφραση ή καθαρίστε την για να χρησιμοποιήσετε την προεπιλογή. Απορρίψτε ένα παλαιότερο ασύμβατο προσχέδιο και υποβάλετε ένα διορθωμένο προσχέδιο.",
    joiner: " ",
  },
  de: {
    invalidSyntax:
      "Ungültige ICU-Syntax. Prüfen Sie Platzhalter und Pluralklauseln.",
    missing: "Fehlend: {names}.",
    unexpected: "Unerwartet: {names}.",
    changed: "Geänderter Werttyp: {names}.",
    guidance:
      "Behalten Sie die Argumentnamen, Werttypen und Rich-Text-Tags der Quelle bei. Korrigieren Sie die Übersetzung oder leeren Sie sie, um den Standard zu verwenden. Lehnen Sie einen älteren inkompatiblen Entwurf ab und reichen Sie einen korrigierten Entwurf ein.",
    joiner: " ",
  },
};

type ValidationSummaryCopy = {
  single: string;
  plural: string;
  moreOne: string;
  moreMany: string;
  end: string;
  separator: string;
};

const VALIDATION_SUMMARY_COPY: Record<
  LocalizedErrorLocale,
  ValidationSummaryCopy
> = {
  zh: {
    single: "请修正标记的字段：{details}{suffix}",
    plural: "请修正标记的字段：{details}{suffix}",
    moreOne: "；另有 1 项问题。",
    moreMany: "；另有 {count} 项问题。",
    end: "。",
    separator: "；",
  },
  es: {
    single: "Corrige el campo resaltado: {details}{suffix}",
    plural: "Corrige los campos resaltados: {details}{suffix}",
    moreOne: "; 1 problema más.",
    moreMany: "; {count} problemas más.",
    end: ".",
    separator: "; ",
  },
  fr: {
    single: "Veuillez corriger le champ mis en évidence : {details}{suffix}",
    plural: "Veuillez corriger les champs mis en évidence : {details}{suffix}",
    moreOne: " ; 1 autre problème.",
    moreMany: " ; {count} autres problèmes.",
    end: ".",
    separator: " ; ",
  },
  ja: {
    single: "強調表示された項目を修正してください：{details}{suffix}",
    plural: "強調表示された項目を修正してください：{details}{suffix}",
    moreOne: "；ほか 1 件の問題があります。",
    moreMany: "；ほか {count} 件の問題があります。",
    end: "。",
    separator: "；",
  },
  ko: {
    single: "강조 표시된 항목을 수정해 주세요: {details}{suffix}",
    plural: "강조 표시된 항목을 수정해 주세요: {details}{suffix}",
    moreOne: "; 외 1건의 문제.",
    moreMany: "; 외 {count}건의 문제.",
    end: ".",
    separator: "; ",
  },
  el: {
    single: "Διορθώστε το επισημασμένο πεδίο: {details}{suffix}",
    plural: "Διορθώστε τα επισημασμένα πεδία: {details}{suffix}",
    moreOne: "; 1 ακόμα πρόβλημα.",
    moreMany: "; {count} ακόμα προβλήματα.",
    end: ".",
    separator: "; ",
  },
  de: {
    single: "Bitte korrigieren Sie das hervorgehobene Feld: {details}{suffix}",
    plural:
      "Bitte korrigieren Sie die hervorgehobenen Felder: {details}{suffix}",
    moreOne: "; 1 weiteres Problem.",
    moreMany: "; {count} weitere Probleme.",
    end: ".",
    separator: "; ",
  },
};

const VALIDATION_DETAIL_PHRASES: Record<string, AccountErrorEntry> = {
  Required: {
    zh: "必填项",
    es: "Obligatorio",
    fr: "Champ requis",
    ja: "必須項目です",
    ko: "필수 입력 항목입니다",
    el: "Υποχρεωτικό πεδίο",
    de: "Erforderlich",
  },
  "Invalid input": {
    zh: "输入无效",
    es: "Entrada no válida",
    fr: "Saisie invalide",
    ja: "入力が無効です",
    ko: "입력이 올바르지 않습니다",
    el: "Μη έγκυρη καταχώριση",
    de: "Ungültige Eingabe",
  },
  "Invalid email": {
    zh: "邮箱格式无效",
    es: "Correo electrónico no válido",
    fr: "Adresse e-mail invalide",
    ja: "メールアドレスの形式が無効です",
    ko: "올바른 이메일 주소가 아닙니다",
    el: "Μη έγκυρη διεύθυνση email",
    de: "Ungültige E-Mail-Adresse",
  },
  "Invalid email address": {
    zh: "邮箱地址无效",
    es: "Dirección de correo electrónico no válida",
    fr: "Adresse e-mail invalide",
    ja: "メールアドレスが無効です",
    ko: "올바른 이메일 주소가 아닙니다",
    el: "Μη έγκυρη διεύθυνση email",
    de: "Ungültige E-Mail-Adresse",
  },
  "Invalid url": {
    zh: "链接地址无效",
    es: "URL no válida",
    fr: "URL invalide",
    ja: "URL が無効です",
    ko: "올바른 URL이 아닙니다",
    el: "Μη έγκυρη διεύθυνση URL",
    de: "Ungültige URL",
  },
  "Invalid URL": {
    zh: "链接地址无效",
    es: "URL no válida",
    fr: "URL invalide",
    ja: "URL が無効です",
    ko: "올바른 URL이 아닙니다",
    el: "Μη έγκυρη διεύθυνση URL",
    de: "Ungültige URL",
  },
  "Invalid selection": {
    zh: "选项无效",
    es: "Selección no válida",
    fr: "Sélection invalide",
    ja: "選択が無効です",
    ko: "올바른 선택이 아닙니다",
    el: "Μη έγκυρη επιλογή",
    de: "Ungültige Auswahl",
  },
  "Invalid format": {
    zh: "格式无效",
    es: "Formato no válido",
    fr: "Format invalide",
    ja: "形式が無効です",
    ko: "형식이 올바르지 않습니다",
    el: "Μη έγκυρη μορφή",
    de: "Ungültiges Format",
  },
  "Choose a valid option": {
    zh: "请选择有效选项",
    es: "Elige una opción válida",
    fr: "Choisissez une option valide",
    ja: "有効な選択肢を選んでください",
    ko: "유효한 옵션을 선택하세요",
    el: "Επιλέξτε μια έγκυρη επιλογή",
    de: "Wählen Sie eine gültige Option aus",
  },
  "Enter a whole number": {
    zh: "请输入整数",
    es: "Introduce un número entero",
    fr: "Saisissez un nombre entier",
    ja: "整数を入力してください",
    ko: "정수를 입력하세요",
    el: "Εισαγάγετε έναν ακέραιο αριθμό",
    de: "Geben Sie eine ganze Zahl ein",
  },
  "Enter a valid number": {
    zh: "请输入有效数字",
    es: "Introduce un número válido",
    fr: "Saisissez un nombre valide",
    ja: "有効な数値を入力してください",
    ko: "올바른 숫자를 입력하세요",
    el: "Εισαγάγετε έναν έγκυρο αριθμό",
    de: "Geben Sie eine gültige Zahl ein",
  },
  "Enter a valid date and time": {
    zh: "请输入有效的日期和时间",
    es: "Introduce una fecha y hora válidas",
    fr: "Saisissez une date et une heure valides",
    ja: "有効な日時を入力してください",
    ko: "올바른 날짜와 시간을 입력하세요",
    el: "Εισαγάγετε έγκυρη ημερομηνία και ώρα",
    de: "Geben Sie ein gültiges Datum und eine gültige Uhrzeit ein",
  },
  "Enter a valid date": {
    zh: "请输入有效的日期",
    es: "Introduce una fecha válida",
    fr: "Saisissez une date valide",
    ja: "有効な日付を入力してください",
    ko: "올바른 날짜를 입력하세요",
    el: "Εισαγάγετε έγκυρη ημερομηνία",
    de: "Geben Sie ein gültiges Datum ein",
  },
  "Enter a valid time": {
    zh: "请输入有效的时间",
    es: "Introduce una hora válida",
    fr: "Saisissez une heure valide",
    ja: "有効な時刻を入力してください",
    ko: "올바른 시간을 입력하세요",
    el: "Εισαγάγετε έγκυρη ώρα",
    de: "Geben Sie eine gültige Uhrzeit ein",
  },
  "Select at least one item": {
    zh: "请至少选择一项",
    es: "Selecciona al menos un elemento",
    fr: "Sélectionnez au moins un élément",
    ja: "1つ以上選択してください",
    ko: "하나 이상 선택하세요",
    el: "Επιλέξτε τουλάχιστον ένα στοιχείο",
    de: "Wählen Sie mindestens einen Eintrag aus",
  },
};

const DYNAMIC_VALIDATION_DETAIL_PHRASES: ReadonlyArray<{
  pattern: RegExp;
  placeholder: string;
  entry: AccountErrorEntry;
}> = [
  {
    pattern: /^Enter at least (\d+) characters$/,
    placeholder: "{n}",
    entry: {
      zh: "请至少输入 {n} 个字符",
      es: "Introduce al menos {n} caracteres",
      fr: "Saisissez au moins {n} caractères",
      ja: "{n}文字以上で入力してください",
      ko: "최소 {n}자 이상 입력하세요",
      el: "Εισαγάγετε τουλάχιστον {n} χαρακτήρες",
      de: "Geben Sie mindestens {n} Zeichen ein",
    },
  },
  {
    pattern: /^Enter at most (\d+) characters$/,
    placeholder: "{n}",
    entry: {
      zh: "最多可输入 {n} 个字符",
      es: "Introduce como máximo {n} caracteres",
      fr: "Saisissez au maximum {n} caractères",
      ja: "{n}文字以内で入力してください",
      ko: "최대 {n}자 이하로 입력하세요",
      el: "Εισαγάγετε το πολύ {n} χαρακτήρες",
      de: "Geben Sie höchstens {n} Zeichen ein",
    },
  },
  {
    pattern: /^Select at least (\d+) items$/,
    placeholder: "{n}",
    entry: {
      zh: "请至少选择 {n} 项",
      es: "Selecciona al menos {n} elementos",
      fr: "Sélectionnez au moins {n} éléments",
      ja: "{n}件以上選択してください",
      ko: "최소 {n}개 이상 선택하세요",
      el: "Επιλέξτε τουλάχιστον {n} στοιχεία",
      de: "Wählen Sie mindestens {n} Einträge aus",
    },
  },
  {
    pattern: /^Select at most (\d+) items$/,
    placeholder: "{n}",
    entry: {
      zh: "最多可选择 {n} 项",
      es: "Selecciona como máximo {n} elementos",
      fr: "Sélectionnez au maximum {n} éléments",
      ja: "{n}件以内で選択してください",
      ko: "최대 {n}개 이하로 선택하세요",
      el: "Επιλέξτε το πολύ {n} στοιχεία",
      de: "Wählen Sie höchstens {n} Einträge aus",
    },
  },
  {
    pattern: /^Enter a value of at least ([+-]?\d+(?:\.\d+)?)$/,
    placeholder: "{n}",
    entry: {
      zh: "请输入不小于 {n} 的数值",
      es: "Introduce un valor de al menos {n}",
      fr: "Saisissez une valeur d'au moins {n}",
      ja: "{n}以上の数値を入力してください",
      ko: "{n} 이상의 값을 입력하세요",
      el: "Εισαγάγετε τιμή τουλάχιστον {n}",
      de: "Geben Sie einen Wert von mindestens {n} ein",
    },
  },
  {
    pattern: /^Enter a value of at most ([+-]?\d+(?:\.\d+)?)$/,
    placeholder: "{n}",
    entry: {
      zh: "请输入不大于 {n} 的数值",
      es: "Introduce un valor de como máximo {n}",
      fr: "Saisissez une valeur d'au plus {n}",
      ja: "{n}以下の数値を入力してください",
      ko: "{n} 이하의 값을 입력하세요",
      el: "Εισαγάγετε τιμή το πολύ {n}",
      de: "Geben Sie einen Wert von höchstens {n} ein",
    },
  },
  {
    pattern: /^Enter a value greater than ([+-]?\d+(?:\.\d+)?)$/,
    placeholder: "{n}",
    entry: {
      zh: "请输入大于 {n} 的数值",
      es: "Introduce un valor mayor que {n}",
      fr: "Saisissez une valeur supérieure à {n}",
      ja: "{n}より大きい数値を入力してください",
      ko: "{n}보다 큰 값을 입력하세요",
      el: "Εισαγάγετε τιμή μεγαλύτερη από {n}",
      de: "Geben Sie einen Wert größer als {n} ein",
    },
  },
  {
    pattern: /^Enter a value less than ([+-]?\d+(?:\.\d+)?)$/,
    placeholder: "{n}",
    entry: {
      zh: "请输入小于 {n} 的数值",
      es: "Introduce un valor menor que {n}",
      fr: "Saisissez une valeur inférieure à {n}",
      ja: "{n}より小さい数値を入力してください",
      ko: "{n}보다 작은 값을 입력하세요",
      el: "Εισαγάγετε τιμή μικρότερη από {n}",
      de: "Geben Sie einen Wert kleiner als {n} ein",
    },
  },
];

function stripTrailingSentencePunctuation(text: string): string {
  return text.replace(/[.。]+$/, "");
}

function localizeValidationDetail(
  detail: string,
  locale: LocalizedErrorLocale,
): string {
  const trimmed = detail.trim();
  const phrase = Object.hasOwn(VALIDATION_DETAIL_PHRASES, trimmed)
    ? VALIDATION_DETAIL_PHRASES[trimmed]
    : undefined;
  if (phrase) return phrase[locale];
  for (const dynamic of DYNAMIC_VALIDATION_DETAIL_PHRASES) {
    const match = dynamic.pattern.exec(trimmed);
    if (match?.[1]) {
      const value = match[1];
      return dynamic.entry[locale].replace(dynamic.placeholder, () => value);
    }
  }
  const withPeriod = `${trimmed}.`;
  const table = getLocaleErrorTable(locale);
  const exact = table
    ? Object.hasOwn(table, trimmed)
      ? table[trimmed]
      : Object.hasOwn(table, withPeriod)
        ? table[withPeriod]
        : undefined
    : undefined;
  if (exact) return stripTrailingSentencePunctuation(exact);
  return VALIDATION_DETAIL_PHRASES["Invalid input"]![locale];
}

type DynamicAccountError =
  | {
      pattern: RegExp;
      placeholder: string;
      entry: AccountErrorEntry;
    }
  | {
      pattern: RegExp;
      localize: (match: RegExpExecArray, locale: LocalizedErrorLocale) => string;
    };

const DYNAMIC_ACCOUNT_ERRORS: readonly DynamicAccountError[] = [
  {
    pattern:
      /^Please correct the highlighted (field|fields): (.+?)(?:; (\d+) more issue(?:\(s\)|s)?)?\.$/,
    localize: (match, locale) => {
      const copy = VALIDATION_SUMMARY_COPY[locale];
      const details = [
        ...new Set(
          (match[2] ?? "")
            .split("; ")
            .map((part) => localizeValidationDetail(part, locale)),
        ),
      ].join(copy.separator);
      const moreCount = match[3] ? Number.parseInt(match[3], 10) : 0;
      const suffix =
        moreCount === 1
          ? copy.moreOne
          : moreCount > 1
            ? copy.moreMany.replace("{count}", () => String(moreCount))
            : copy.end;
      const template = match[1] === "field" ? copy.single : copy.plural;
      return template.replace(/\{details\}|\{suffix\}/g, (token) =>
        token === "{details}" ? details : suffix,
      );
    },
  },
  {
    pattern: /^Too late to excuse — this meeting is within (\d+) minutes\.$/,
    placeholder: "{minutes}",
    entry: {
      zh: "已超过请假截止时间——距离本次会议开始不足 {minutes} 分钟。",
      es: "Demasiado tarde para justificarse: esta reunión comienza en menos de {minutes} minutos.",
      fr: "Trop tard pour vous excuser : cette réunion commence dans moins de {minutes} minutes.",
      ja: "欠席連絡の期限を過ぎています — このミーティング開始まで {minutes} 分以内です。",
      ko: "결석 사유 제출 기한이 지났습니다 — 이 회의 시작까지 {minutes}분 이내입니다.",
      el: "Πολύ αργά για δικαιολόγηση — αυτή η συνάντηση ξεκινά σε λιγότερο από {minutes} λεπτά.",
      de: "Zu spät zum Entschuldigen – dieses Treffen beginnt in weniger als {minutes} Minuten.",
    },
  },
  {
    pattern: /^Too late to change — this meeting is within (\d+) minutes\.$/,
    placeholder: "{minutes}",
    entry: {
      zh: "已超过更改截止时间——距离本次会议开始不足 {minutes} 分钟。",
      es: "Demasiado tarde para cambiarlo: esta reunión comienza en menos de {minutes} minutos.",
      fr: "Trop tard pour modifier : cette réunion commence dans moins de {minutes} minutes.",
      ja: "変更の期限を過ぎています — このミーティング開始まで {minutes} 分以内です。",
      ko: "변경 기한이 지났습니다 — 이 회의 시작까지 {minutes}분 이내입니다.",
      el: "Πολύ αργά για αλλαγή — αυτή η συνάντηση ξεκινά σε λιγότερο από {minutes} λεπτά.",
      de: "Zu spät zum Ändern – dieses Treffen beginnt in weniger als {minutes} Minuten.",
    },
  },
  {
    pattern:
      /^Every student must have every selected subject\. Missing assignments: (.+)$/,
    placeholder: "{missing}",
    entry: {
      zh: "每位学习伙伴都必须已分配所有所选科目。缺少的配对分配：{missing}",
      es: "Cada estudiante debe tener todas las asignaturas seleccionadas. Asignaciones faltantes: {missing}",
      fr: "Chaque élève doit avoir toutes les matières sélectionnées. Attributions manquantes : {missing}",
      ja: "すべての生徒が選択されたすべての科目を持っている必要があります。不足している割り当て：{missing}",
      ko: "모든 학생이 선택한 모든 과목을 가지고 있어야 합니다. 누락된 배정: {missing}",
      el: "Κάθε μαθητής πρέπει να έχει όλα τα επιλεγμένα μαθήματα. Ελλιπείς αναθέσεις: {missing}",
      de: "Alle Lernenden müssen alle ausgewählten Fächer haben. Fehlende Zuordnungen: {missing}",
    },
  },
  {
    pattern:
      /^Invalid ICU syntax\. Check placeholders and plural clauses\. Keep the source argument names, value types and rich-text tags\. Correct the translation or clear it to use the default\. Reject an older incompatible draft and submit a corrected draft\.$/,
    localize: (_match, locale) => {
      const copy = ICU_VALIDATION_COPY[locale];
      return `${copy.invalidSyntax}${copy.joiner}${copy.guidance}`;
    },
  },
  {
    pattern:
      /^(?=Missing:|Unexpected:|Changed value type:)(?:Missing: ([^.]+)\. )?(?:Unexpected: ([^.]+)\. )?(?:Changed value type: ([^.]+)\. )?Keep the source argument names, value types and rich-text tags\. Correct the translation or clear it to use the default\. Reject an older incompatible draft and submit a corrected draft\.$/,
    localize: (match, locale) => {
      const copy = ICU_VALIDATION_COPY[locale];
      const parts: string[] = [];
      if (match[1]) {
        const names = match[1];
        parts.push(copy.missing.replace("{names}", () => names));
      }
      if (match[2]) {
        const names = match[2];
        parts.push(copy.unexpected.replace("{names}", () => names));
      }
      if (match[3]) {
        const names = match[3];
        parts.push(copy.changed.replace("{names}", () => names));
      }
      parts.push(copy.guidance);
      return parts.join(copy.joiner);
    },
  },
];

/**
 * Localizes known English server error messages for `/my-account`, `/settings`,
 * `/suspended`, and participant workspace flows across all bundled locales.
 * Entries that define an `en` override (such as raw tRPC codes like `NOT_FOUND`)
 * also map to friendly English copy; unknown messages return the original
 * message unchanged.
 */
export function localizeAccountError(message: string, locale: string): string {
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0];
  if (
    isBrowserTransportNetworkMessage(message) ||
    isAbortErrorMessage(message)
  ) {
    if (
      primary &&
      primary !== "en" &&
      Object.hasOwn(TRANSPORT_NETWORK_ERROR, primary)
    ) {
      return TRANSPORT_NETWORK_ERROR[primary as LocalizedErrorLocale];
    }
    return TRANSPORT_NETWORK_ERROR.en ?? message;
  }
  if (isUpstreamParseErrorMessage(message)) {
    if (
      primary &&
      primary !== "en" &&
      Object.hasOwn(UPSTREAM_UNAVAILABLE_ERROR, primary)
    ) {
      return UPSTREAM_UNAVAILABLE_ERROR[primary as LocalizedErrorLocale];
    }
    return UPSTREAM_UNAVAILABLE_ERROR.en ?? message;
  }
  if (message.startsWith(COMPLETE_REQUIRED_FIELDS_PREFIX)) {
    if (
      primary &&
      primary !== "en" &&
      Object.hasOwn(COMPLETE_REQUIRED_FIELDS_ERROR, primary)
    ) {
      return COMPLETE_REQUIRED_FIELDS_ERROR[primary as LocalizedErrorLocale];
    }
    return COMPLETE_REQUIRED_FIELDS_ERROR.en ?? message;
  }
  if (primary && primary !== "en") {
    const table = getLocaleErrorTable(primary);
    if (table && Object.hasOwn(table, message)) {
      return table[message]!;
    }
  }
  if (Object.hasOwn(EN_ACCOUNT_ERRORS, message)) {
    return EN_ACCOUNT_ERRORS[message]!;
  }
  for (const dynamic of DYNAMIC_ACCOUNT_ERRORS) {
    const match = dynamic.pattern.exec(message);
    if (!match) continue;
    if ("localize" in dynamic) {
      if (
        primary &&
        primary !== "en" &&
        Object.hasOwn(ICU_VALIDATION_COPY, primary)
      ) {
        return dynamic.localize(match, primary as LocalizedErrorLocale);
      }
      return message;
    }
    if (!match[1]) continue;
    const captured = match[1];
    if (primary && primary !== "en" && Object.hasOwn(dynamic.entry, primary)) {
      return dynamic.entry[primary as LocalizedErrorLocale].replace(
        dynamic.placeholder,
        () => captured,
      );
    }
    return dynamic.entry.en
      ? dynamic.entry.en.replace(dynamic.placeholder, () => captured)
      : message;
  }
  return message;
}

/**
 * Returns true when `locale` has English as its primary language subtag (or is empty).
 */
export function isEnglishErrorLocale(locale: string): boolean {
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0];
  return !primary || primary === "en";
}

const LOCALIZED_OUTPUTS_CACHE = new WeakMap<
  Record<string, string>,
  Set<string>
>();

function localizedOutputsForLocale(locale: LocalizedErrorLocale): Set<string> {
  const table = getLocaleErrorTable(locale);
  if (table) {
    const cached = LOCALIZED_OUTPUTS_CACHE.get(table);
    if (cached) return cached;
    const values = new Set<string>(Object.values(table));
    values.add(COMPLETE_REQUIRED_FIELDS_ERROR[locale]);
    values.add(TRANSPORT_NETWORK_ERROR[locale]);
    values.add(UPSTREAM_UNAVAILABLE_ERROR[locale]);
    LOCALIZED_OUTPUTS_CACHE.set(table, values);
    return values;
  }
  return new Set([
    COMPLETE_REQUIRED_FIELDS_ERROR[locale],
    TRANSPORT_NETWORK_ERROR[locale],
    UPSTREAM_UNAVAILABLE_ERROR[locale],
  ]);
}

/**
 * Returns true when `message` is already a known localized output produced by
 * `localizeAccountError(..., locale)` (static or dynamic) for `locale`, so
 * repeated calls to `localizeAccountErrorOrFallback` are strictly idempotent
 * even for pure-ASCII Latin locales (`de`/`es`/`fr`) or strings containing
 * typographic punctuation (`—`, `–`, `“`, `”`, `…`).
 */
export function isKnownLocalizedAccountError(
  message: string,
  locale: string,
): boolean {
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0];
  if (!primary || primary === "en") return false;
  if (!Object.hasOwn(ICU_VALIDATION_COPY, primary)) return false;
  const loc = primary as LocalizedErrorLocale;
  if (localizedOutputsForLocale(loc).has(message)) return true;
  const validation = VALIDATION_SUMMARY_COPY[loc];
  const singlePrefix = validation.single.split("{details}")[0] ?? "";
  const pluralPrefix = validation.plural.split("{details}")[0] ?? "";
  if (
    (singlePrefix && message.startsWith(singlePrefix)) ||
    (pluralPrefix && message.startsWith(pluralPrefix))
  ) {
    return true;
  }
  const icu = ICU_VALIDATION_COPY[loc];
  if (message.includes(icu.guidance)) return true;
  for (const dynamic of DYNAMIC_ACCOUNT_ERRORS) {
    if (!("entry" in dynamic)) continue;
    const template = dynamic.entry[loc];
    const [before = "", after = ""] = template.split(dynamic.placeholder);
    if (
      before &&
      message.startsWith(before) &&
      (!after || message.endsWith(after)) &&
      message.length > before.length + after.length
    ) {
      return true;
    }
  }
  return false;
}

function isResolvedForTargetLocale(
  trimmed: string,
  localized: string,
  locale: string,
): boolean {
  if (isEnglishErrorLocale(locale)) {
    return localized !== trimmed;
  }
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0];
  // For bundled non-English locales, require an actual target-locale match so
  // an EN_ACCOUNT_ERRORS fallthrough when the locale table is unhydrated never
  // masks the caller's localized fallback.
  if (primary && Object.hasOwn(ICU_VALIDATION_COPY, primary)) {
    return isKnownLocalizedAccountError(localized, locale);
  }
  // For custom non-bundled non-English locales, only treat as resolved if a
  // registered locale table explicitly matched; otherwise fall back to the
  // caller's translated fallback rather than leaking EN_ACCOUNT_ERRORS.
  if (primary) {
    const table = getLocaleErrorTable(primary);
    if (table && Object.hasOwn(table, trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Localizes a server or transport error message and falls back to `fallback` in
 * non-English locales whenever `message` is empty or unmapped raw English text
 * (such as browser transport strings like `"Offline"` or `"Failed to fetch"`).
 * Idempotent when given a message already produced by `localizeAccountError`.
 */
export function localizeAccountErrorOrFallback(
  message: string | null | undefined,
  locale: string,
  fallback: string,
): string {
  const trimmed = message?.trim();
  if (!trimmed) return fallback;
  const localized = localizeAccountError(trimmed, locale);
  if (isResolvedForTargetLocale(trimmed, localized, locale)) {
    return localized;
  }
  if (isEnglishErrorLocale(locale)) {
    return message!;
  }
  return fallback;
}

export type LocalizableClientError =
  | string
  | {
      name?: string | null;
      message?: string | null;
      data?: { code?: string | null } | null;
    }
  | null
  | undefined;

/**
 * Shared client error localizer for inline notices, toasts, and query panels.
 * Localizes known catalog/dynamic server messages (falling back to a localized
 * tRPC error code when available) and guarantees non-English locales never
 * leak unmapped raw English text by returning `fallback`.
 */
export function localizeClientError(
  error: LocalizableClientError,
  locale: string,
  fallback: string,
): string {
  const rawMessage = typeof error === "string" ? error : error?.message;
  const trimmed = rawMessage?.trim();
  if (trimmed) {
    const localized = localizeAccountError(trimmed, locale);
    if (isResolvedForTargetLocale(trimmed, localized, locale)) {
      return localized;
    }
    if (isEnglishErrorLocale(locale)) {
      return rawMessage!;
    }
  }
  const code =
    typeof error === "object" && error !== null
      ? error.data?.code?.trim()
      : undefined;
  if (code) {
    const localizedCode = localizeAccountError(code, locale);
    if (isResolvedForTargetLocale(code, localizedCode, locale)) {
      return localizedCode;
    }
  }
  return fallback;
}
