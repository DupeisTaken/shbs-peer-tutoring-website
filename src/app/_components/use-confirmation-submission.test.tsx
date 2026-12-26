/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  QueryClientProvider,
  useMutation,
} from "@tanstack/react-query";
import { useConfirmationSubmission } from "./use-confirmation-submission";
import { createTestQueryClient } from "~/test/query-client";

afterEach(cleanup);
it("uses actual mutation completion for repeated identical errors without observing pending props", async () => {
  const failure = new Error("Same rejection");
  const write = vi.fn(async () => {
    throw failure;
  });
  const client = createTestQueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  function Harness() {
    const mutation = useMutation({ mutationFn: write });
    // Model a caller whose pending render is absent/batched: the promise is the
    // authoritative completion signal, and the displayed error never changes.
    const review = useConfirmationSubmission(false, failure.message);
    return (
      <button
        disabled={review.admitted}
        onClick={() => review.run(() => mutation.mutateAsync())}
      >
        Confirm
      </button>
    );
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: "Confirm",
  });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(button.disabled).toBe(false));
  view.unmount();
  client.clear();
});

const declinedCases: ReadonlyArray<
  readonly [
    string,
    () =>
      | boolean
      | { admitted: false }
      | Promise<boolean | { admitted: false }>,
  ]
> = [
  ["sync false", () => false],
  ["sync declined object", () => ({ admitted: false })],
  ["async false", async () => false],
  ["async declined object", async () => ({ admitted: false })],
];

it.each(declinedCases)(
  "releases admitted state and notifies onDeclined when callback returns %s",
  async (_label, decline) => {
    const onDeclined = vi.fn();
    let allow = false;
    const admittedWrite = vi.fn(async () => "ok");
    function Harness() {
      const review = useConfirmationSubmission(false);
      return (
        <button
          disabled={review.admitted}
          onClick={() =>
            review.run(() => (allow ? admittedWrite() : decline()), {
              onDeclined,
            })
          }
        >
          Confirm
        </button>
      );
    }
    const view = render(<Harness />);
    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Confirm",
    });
    fireEvent.click(button);
    await waitFor(() => expect(onDeclined).toHaveBeenCalledTimes(1));
    expect(button.disabled).toBe(false);
    expect(admittedWrite).not.toHaveBeenCalled();

    // Subsequent deliberate confirmation succeeds once admission is permitted.
    allow = true;
    fireEvent.click(button);
    expect(admittedWrite).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    view.unmount();
  },
);
