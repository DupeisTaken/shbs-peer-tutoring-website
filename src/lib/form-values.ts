/** FormData entries may also be files. These text-only forms reject that ambiguity. */
export function formText(data: FormData, key: string): string {
  const value = data.get(key);
  return typeof value === "string" ? value : "";
}
