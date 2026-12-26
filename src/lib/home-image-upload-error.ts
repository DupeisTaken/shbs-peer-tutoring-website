import { LOCALES, type Locale } from "~/i18n/config";
import { isTransportNetworkMessage } from "./transport-error";

type UploadErrorKind =
  | "forbidden"
  | "tooLarge"
  | "unsupportedType"
  | "dimensionsExceeded"
  | "framesExceeded"
  | "malformedImage"
  | "timeout"
  | "emptyFile"
  | "missingFile"
  | "unavailable"
  | "badRequest"
  | "network";

const COPY: Record<UploadErrorKind, Record<Locale, string>> = {
  forbidden: {
    en: "You do not have permission to upload images.",
    zh: "你没有权限上传图片。",
    es: "No tienes permiso para subir imágenes.",
    fr: "Vous n'avez pas l'autorisation de téléverser des images.",
    de: "Sie haben keine Berechtigung, Bilder hochzuladen.",
    ja: "画像をアップロードする権限がありません。",
    ko: "이미지를 업로드할 권한이 없습니다.",
    el: "Δεν έχετε άδεια για μεταφόρτωση εικόνων.",
  },
  tooLarge: {
    en: "This image is too large (max {maxMb} MB). Choose a smaller PNG, JPEG, WebP, or GIF file.",
    zh: "图片过大（最大 {maxMb} MB）。请选择更小的 PNG、JPEG、WebP 或 GIF 文件。",
    es: "Esta imagen es demasiado grande (máximo {maxMb} MB). Elige un archivo PNG, JPEG, WebP o GIF más pequeño.",
    fr: "Cette image est trop volumineuse ({maxMb} Mo max). Choisissez un fichier PNG, JPEG, WebP ou GIF plus petit.",
    de: "Dieses Bild ist zu groß (max. {maxMb} MB). Wählen Sie eine kleinere PNG-, JPEG-, WebP- oder GIF-Datei.",
    ja: "画像サイズが大きすぎます（最大 {maxMb} MB）。より小さい PNG・JPEG・WebP・GIF ファイルを選択してください。",
    ko: "이미지 크기가 너무 큽니다(최대 {maxMb}MB). 더 작은 PNG, JPEG, WebP 또는 GIF 파일을 선택하세요.",
    el: "Αυτή η εικόνα είναι πολύ μεγάλη (έως {maxMb} MB). Επιλέξτε ένα μικρότερο αρχείο PNG, JPEG, WebP ή GIF.",
  },
  unsupportedType: {
    en: "Unsupported image format. Choose a PNG, JPEG, WebP, or GIF file.",
    zh: "不支持的图片格式。请选择 PNG、JPEG、WebP 或 GIF 文件。",
    es: "Formato de imagen no compatible. Elige un archivo PNG, JPEG, WebP o GIF.",
    fr: "Format d'image non pris en charge. Choisissez un fichier PNG, JPEG, WebP ou GIF.",
    de: "Nicht unterstütztes Bildformat. Wählen Sie eine PNG-, JPEG-, WebP- oder GIF-Datei.",
    ja: "対応していない画像形式です。PNG・JPEG・WebP・GIF ファイルを選択してください。",
    ko: "지원되지 않는 이미지 형식입니다. PNG, JPEG, WebP 또는 GIF 파일을 선택하세요.",
    el: "Μη υποστηριζόμενη μορφή εικόνας. Επιλέξτε αρχείο PNG, JPEG, WebP ή GIF.",
  },
  dimensionsExceeded: {
    en: "This image is too large in dimensions (max {maxDim} px). Resize it to a smaller size and try again.",
    zh: "图片尺寸过大（最大 {maxDim} 像素）。请缩小图片尺寸后再上传。",
    es: "Las dimensiones de esta imagen son demasiado grandes (máximo {maxDim} px). Reduce su tamaño e inténtalo de nuevo.",
    fr: "Les dimensions de cette image sont trop grandes ({maxDim} px max). Redimensionnez-la avant de réessayer.",
    de: "Die Abmessungen dieses Bildes sind zu groß (max. {maxDim} px). Verkleinern Sie das Bild und versuchen Sie es erneut.",
    ja: "画像の解像度が大きすぎます（最大 {maxDim} px）。サイズを小さくしてから再度お試しください。",
    ko: "이미지 해상도가 너무 큽니다(최대 {maxDim}px). 크기를 줄인 후 다시 시도하세요.",
    el: "Οι διαστάσεις αυτής της εικόνας είναι πολύ μεγάλες (έως {maxDim} px). Μειώστε το μέγεθός της και προσπαθήστε ξανά.",
  },
  framesExceeded: {
    en: "This animated image has too many frames (max {maxFrames}). Reduce the number of frames or use a static image.",
    zh: "动图帧数过多（最多 {maxFrames} 帧）。请减少帧数或改用静态图片。",
    es: "Esta imagen animada tiene demasiados fotogramas (máximo {maxFrames}). Reduce el número de fotogramas o usa una imagen estática.",
    fr: "Cette image animée contient trop d'images ({maxFrames} max). Réduisez le nombre d'images ou utilisez une image fixe.",
    de: "Dieses animierte Bild enthält zu viele Einzelbilder (max. {maxFrames}). Verringern Sie die Bildanzahl oder verwenden Sie ein statisches Bild.",
    ja: "アニメーション画像のフレーム数が多すぎます（最大 {maxFrames} フレーム）。フレーム数を減らすか静止画を使用してください。",
    ko: "애니메이션 이미지의 프레임 수가 너무 많습니다(최대 {maxFrames}개). 프레임 수를 줄이거나 정적 이미지를 사용하세요.",
    el: "Αυτή η κινούμενη εικόνα έχει πάρα πολλά καρέ (έως {maxFrames}). Μειώστε τα καρέ ή χρησιμοποιήστε στατική εικόνα.",
  },
  malformedImage: {
    en: "This image file appears damaged or invalid. Re-export it as a standard PNG, JPEG, WebP, or GIF and upload the new copy.",
    zh: "该图片文件可能已损坏或格式异常。请将其重新导出为标准 PNG、JPEG、WebP 或 GIF 文件后再上传。",
    es: "Este archivo de imagen parece estar dañado o no ser válido. Vuélvelo a exportar como PNG, JPEG, WebP o GIF estándar y sube la nueva copia.",
    fr: "Ce fichier image semble endommagé ou invalide. Réexportez-le en PNG, JPEG, WebP ou GIF standard, puis téléversez la nouvelle copie.",
    de: "Diese Bilddatei scheint beschädigt oder ungültig zu sein. Exportieren Sie sie erneut als Standard-PNG, -JPEG, -WebP oder -GIF und laden Sie die neue Datei hoch.",
    ja: "この画像ファイルは破損しているか無効です。標準の PNG・JPEG・WebP・GIF として書き出し直してからアップロードしてください。",
    ko: "이미지 파일이 손상되었거나 올바르지 않습니다. 표준 PNG, JPEG, WebP 또는 GIF로 다시 내보낸 뒤 업로드하세요.",
    el: "Αυτό το αρχείο εικόνας φαίνεται κατεστραμμένο ή μη έγκυρο. Εξαγάγετέ το ξανά ως τυπικό PNG, JPEG, WebP ή GIF και μεταφορτώστε το νέο αντίγραφο.",
  },
  timeout: {
    en: "The upload timed out. Check your connection and try again.",
    zh: "上传超时，请检查网络后重试。",
    es: "La subida agotó el tiempo de espera. Comprueba tu conexión e inténtalo de nuevo.",
    fr: "Le téléversement a expiré. Vérifiez votre connexion et réessayez.",
    de: "Zeitüberschreitung beim Hochladen. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.",
    ja: "アップロードがタイムアウトしました。接続を確認してもう一度お試しください。",
    ko: "업로드 시간이 초과되었습니다. 연결을 확인한 후 다시 시도하세요.",
    el: "Έληξε ο χρόνος αναμονής της μεταφόρτωσης. Ελέγξτε τη σύνδεσή σας και προσπαθήστε ξανά.",
  },
  emptyFile: {
    en: "The selected file is empty. Choose a valid image.",
    zh: "所选文件为空，请选择有效的图片。",
    es: "El archivo seleccionado está vacío. Elige una imagen válida.",
    fr: "Le fichier sélectionné est vide. Choisissez une image valide.",
    de: "Die ausgewählte Datei ist leer. Wählen Sie ein gültiges Bild aus.",
    ja: "選択されたファイルは空です。有効な画像を選択してください。",
    ko: "선택한 파일이 비어 있습니다. 유효한 이미지를 선택하세요.",
    el: "Το επιλεγμένο αρχείο είναι κενό. Επιλέξτε μια έγκυρη εικόνα.",
  },
  missingFile: {
    en: "Choose an image file to upload.",
    zh: "请选择要上传的图片文件。",
    es: "Elige un archivo de imagen para subir.",
    fr: "Choisissez un fichier image à téléverser.",
    de: "Wählen Sie eine Bilddatei zum Hochladen aus.",
    ja: "アップロードする画像ファイルを選択してください。",
    ko: "업로드할 이미지 파일을 선택하세요.",
    el: "Επιλέξτε ένα αρχείο εικόνας για μεταφόρτωση.",
  },
  unavailable: {
    en: "Image uploads are temporarily unavailable. Try again in a moment.",
    zh: "图片上传服务暂时不可用，请稍后重试。",
    es: "La subida de imágenes no está disponible temporalmente. Inténtalo de nuevo en un momento.",
    fr: "Le téléversement d'images est temporairement indisponible. Réessayez dans un instant.",
    de: "Der Bildupload ist vorübergehend nicht verfügbar. Versuchen Sie es in einem Moment erneut.",
    ja: "画像のアップロードは一時的に利用できません。しばらくしてからもう一度お試しください。",
    ko: "이미지 업로드를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도하세요.",
    el: "Η μεταφόρτωση εικόνων δεν είναι προσωρινά διαθέσιμη. Προσπαθήστε ξανά σε λίγο.",
  },
  badRequest: {
    en: "Could not read the uploaded image. Choose the file again and retry.",
    zh: "无法读取上传的图片，请重新选择文件后再试。",
    es: "No se pudo leer la imagen subida. Vuelve a elegir el archivo e inténtalo de nuevo.",
    fr: "Impossible de lire l'image téléversée. Sélectionnez le fichier à nouveau et réessayez.",
    de: "Das hochgeladene Bild konnte nicht gelesen werden. Wählen Sie die Datei erneut aus und versuchen Sie es noch einmal.",
    ja: "アップロードされた画像を読み込めませんでした。ファイルを選び直してもう一度お試しください。",
    ko: "업로드한 이미지를 읽을 수 없습니다. 파일을 다시 선택한 후 재시도하세요.",
    el: "Δεν ήταν δυνατή η ανάγνωση της εικόνας. Επιλέξτε ξανά το αρχείο και προσπαθήστε ξανά.",
  },
  network: {
    en: "Could not reach the server. Check your connection and try again.",
    zh: "无法连接到服务器，请检查网络后重试。",
    es: "No se pudo conectar con el servidor. Comprueba tu conexión e inténtalo de nuevo.",
    fr: "Impossible de joindre le serveur. Vérifiez votre connexion et réessayez.",
    de: "Der Server ist nicht erreichbar. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.",
    ja: "サーバーに接続できませんでした。接続を確認してもう一度お試しください。",
    ko: "서버에 연결할 수 없습니다. 연결을 확인한 후 다시 시도하세요.",
    el: "Δεν ήταν δυνατή η σύνδεση με τον διακομιστή. Ελέγξτε τη σύνδεσή σας και προσπαθήστε ξανά.",
  },
};

function normalizeLocale(locale: string): Locale {
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0];
  return (LOCALES as readonly string[]).includes(primary ?? "")
    ? (primary as Locale)
    : "en";
}

/**
 * Maps `/api/admin/home-images` HTTP status codes and terse API error tokens
 * into plain-language localized user guidance across all bundled locales.
 */
export function formatHomeImageUploadError(
  status: number | null,
  apiError: string | null | undefined,
  locale: string,
  fallback: string,
  apiCode?: string | null,
): string {
  const loc = normalizeLocale(locale);
  const raw = apiError?.trim() ?? "";
  const code = (apiCode?.trim() ?? "").toUpperCase();

  if (status === 403 || /^forbidden$/i.test(raw)) {
    return COPY.forbidden[loc];
  }
  const sizeMatch = /(?:file too large|exceeds maximum size)\s*\((?:max\s*)?(\d+)\s*MB\)/i.exec(raw);
  if (
    status === 413 ||
    code === "TOO_LARGE" ||
    /^TOO_LARGE$/i.test(raw) ||
    sizeMatch ||
    /^file too large\b/i.test(raw)
  ) {
    const maxMb = sizeMatch?.[1] ?? "2";
    return COPY.tooLarge[loc].replace("{maxMb}", maxMb);
  }
  if (
    status === 415 ||
    code === "UNSUPPORTED_TYPE" ||
    /^UNSUPPORTED_TYPE$/i.test(raw) ||
    /^unsupported(?: image)? type\b/i.test(raw)
  ) {
    return COPY.unsupportedType[loc];
  }
  if (
    code === "DIMENSIONS_EXCEEDED" ||
    /^DIMENSIONS_EXCEEDED$/i.test(raw) ||
    /\bdimensions?\b.*\bexceed/i.test(raw) ||
    /\bframe exceeds maximum allowed\b/i.test(raw)
  ) {
    const dimMatch = /\((\d+)\s*[x×]\s*(\d+)\)/i.exec(raw);
    const maxDim = dimMatch ? `${dimMatch[1]}×${dimMatch[2]}` : "4096×4096";
    return COPY.dimensionsExceeded[loc].replace("{maxDim}", maxDim);
  }
  if (
    code === "FRAMES_EXCEEDED" ||
    code === "TOO_MANY_FRAMES" ||
    /^(?:FRAMES_EXCEEDED|TOO_MANY_FRAMES)$/i.test(raw) ||
    /exceeds maximum allowed frames|too many frames/i.test(raw)
  ) {
    const frameMatch = /\((\d+)\)/.exec(raw);
    const maxFrames = frameMatch?.[1] ?? "120";
    return COPY.framesExceeded[loc].replace("{maxFrames}", maxFrames);
  }
  if (
    code === "MALFORMED" ||
    /^MALFORMED$/i.test(raw) ||
    /\b(?:truncated|corrupted|incomplete|malformed|unterminated)\b/i.test(raw) ||
    /\binvalid\s+(?:image|png|apng|jpeg|webp|vp8|vp8l|vp8x|gif)\b/i.test(raw) ||
    /\bunexpected\s+(?:byte|block)\b/i.test(raw) ||
    /\b(?:duplicate|missing)\s+(?:png|apng|gif)\b/i.test(raw) ||
    /\b(?:png must begin|webp container does not contain|empty image payload|trailing data after webp|apng fctl count exceeds)\b/i.test(raw)
  ) {
    return COPY.malformedImage[loc];
  }
  if (status === 408 || /timed out/i.test(raw)) {
    return COPY.timeout[loc];
  }
  if (/^empty file$/i.test(raw)) {
    return COPY.emptyFile[loc];
  }
  if (/^missing file$/i.test(raw)) {
    return COPY.missingFile[loc];
  }
  if (status === 503 || /^unavailable$/i.test(raw)) {
    return COPY.unavailable[loc];
  }
  if (
    status === 400 ||
    /^expected multipart form data$/i.test(raw) ||
    /^invalid content-length$/i.test(raw)
  ) {
    return COPY.badRequest[loc];
  }
  if (status === null && isTransportNetworkMessage(raw)) {
    return COPY.network[loc];
  }
  return fallback;
}
