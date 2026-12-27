const nonempty = (value: string | null | undefined) =>
  value?.trim() ? value.trim() : undefined;
/** Human identities, including historical requesters; IDs remain values, never UI labels. */
export function requesterLabels(
  requests: { requesterId: string; requesterName: string }[],
  users: {
    id: string;
    name: string | null;
    username: string | null;
    email: string | null;
  }[],
) {
  const byId = new Map(users.map((user) => [user.id, user]));
  const rows = requests.map((request) => {
    const user = byId.get(request.requesterId);
    const recordedName = nonempty(request.requesterName);
    const name =
      nonempty(user?.name) ??
      nonempty(user?.username) ??
      nonempty(user?.email) ??
      (recordedName && recordedName !== request.requesterId.trim()
        ? recordedName
        : "Former team member");
    return {
      id: request.requesterId,
      name,
      email: nonempty(user?.email),
      username: nonempty(user?.username),
    };
  });
  return rows
    .map((row) => ({
      id: row.id,
      label:
        rows.filter((other) => other.name === row.name).length > 1
          ? `${row.name} (${row.email ?? row.username ?? "former account"})`
          : row.name,
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}
