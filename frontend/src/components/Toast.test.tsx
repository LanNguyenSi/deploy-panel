import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ToastProvider, useToast } from "./Toast";

function Trigger({ message }: { message: string }) {
  const { toast } = useToast();
  return <button onClick={() => toast(message, "error")}>Show</button>;
}

describe("Toast width", () => {
  // jsdom does no layout: these are the two declarations that keep a long
  // unbroken text inside the screen. The measured widths need a real browser.
  it("wraps long unbroken text and keeps the stack within the screen minus both margins", async () => {
    const message = "x".repeat(300);
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Trigger message={message} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Show" }));

    const toast = screen.getByRole("alert");
    expect(toast).toHaveTextContent(message);
    expect(toast.style.overflowWrap).toBe("anywhere");
    const stack = toast.parentElement as HTMLElement;
    expect(stack.style.right).toBe("var(--space-6)");
    expect(stack.style.maxWidth).toBe("calc(100% - 2 * var(--space-6))");
  });
});
