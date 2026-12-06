import { redirect } from "next/navigation";

/** Legacy management account route — consolidated onto canonical /my-account (#928). */
export default function AccountPage() {
  redirect("/my-account");
}
