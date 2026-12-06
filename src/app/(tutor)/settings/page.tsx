import { redirect } from "next/navigation";

/** Legacy tutor settings route — consolidated onto canonical /my-account (#928). */
export default function SettingsPage() {
  redirect("/my-account");
}
