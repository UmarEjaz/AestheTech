// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { useState, type ReactElement } from "react";

const { mockPreview, mockToastSuccess, mockToastError } = vi.hoisted(() => ({ mockPreview: vi.fn(), mockToastSuccess: vi.fn(), mockToastError: vi.fn() }));
vi.mock("@/lib/actions/settings", () => ({ previewTimezoneOverlaps: (...a: unknown[]): unknown => mockPreview(...a) }));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]): unknown => mockToastSuccess(...a), error: (...a: unknown[]): unknown => mockToastError(...a) } }));

import { useTimezoneConfirm, savedSettingsToast } from "./use-timezone-confirm";

/** Asks about London when pressed, and shows the answer. */
function Harness(): ReactElement {
  const { confirmTimezone, timezoneDialog } = useTimezoneConfirm();
  const [answer, setAnswer] = useState("none yet");
  return (
    <>
      <button onClick={async () => setAnswer(String(await confirmTimezone("Europe/London")))}>Save</button>
      <p>Answer: {answer}</p>
      {timezoneDialog}
    </>
  );
}

const clash = "Emma Wilson's Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at Karachi.";

beforeEach((): void => {
  vi.clearAllMocks();
});

describe("asking before a timezone change makes shifts overlap", () => {
  it("goes straight on when nothing would overlap", async () => {
    mockPreview.mockResolvedValue({ success: true, data: { clashes: [], more: 0, canSeeSchedules: true } });
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Answer: true");
    expect(mockPreview).toHaveBeenCalledWith("Europe/London");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("lists what would overlap, and saves on Save anyway", async () => {
    mockPreview.mockResolvedValue({ success: true, data: { clashes: [clash], more: 0, canSeeSchedules: true } });
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Changing to Europe/London creates 1 shift overlap with another branch")).toBeTruthy();
    expect(screen.getByText(clash)).toBeTruthy();
    expect(screen.getByText(/fix the shifts on the Schedules page afterwards/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save anyway" }));
    await screen.findByText("Answer: true");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("doesn't save on Cancel", async () => {
    mockPreview.mockResolvedValue({ success: true, data: { clashes: [clash, `${clash} 2`], more: 0, canSeeSchedules: false } });
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Changing to Europe/London creates 2 shift overlaps with another branch")).toBeTruthy();
    expect(screen.getByText(/ask someone who manages schedules to fix them afterwards/)).toBeTruthy(); // they can't open Schedules
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Answer: false");
  });

  it("when the check fails, says so and still offers to save (the save checks everything again)", async () => {
    mockPreview.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ success: false, error: "Couldn't check the shifts for that timezone. Please try again." });
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Couldn't check for overlapping shifts")).toBeTruthy();
    expect(screen.getByText(/Something went wrong, so we can.t tell/)).toBeTruthy();
    expect(screen.getByText(/You can save anyway, then check the Schedules page or ask someone who manages schedules\./)).toBeTruthy(); // not known whether they can open it
    fireEvent.click(screen.getByRole("button", { name: "Save anyway" }));
    await screen.findByText("Answer: true");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Save" })); // a refused check is offered the same way
    expect(await screen.findByText("Couldn't check for overlapping shifts")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Answer: false");
    expect(mockToastError).not.toHaveBeenCalled();
  });
});

describe("the message after saving", () => {
  /** Checks first (they could open Schedules then), then saves with what the save found. */
  function SaveHarness({ found }: { found: { clashes: string[]; more: number } }): ReactElement {
    const { confirmTimezone, timezoneDialog, savedToast } = useTimezoneConfirm();
    return (
      <>
        <button onClick={async () => { if (await confirmTimezone("Europe/London")) savedToast(found); }}>Save</button>
        {timezoneDialog}
      </>
    );
  }

  it("goes by what the save found: only a count means they can't open Schedules now, even if they could when it checked", async () => {
    mockPreview.mockResolvedValue({ success: true, data: { clashes: [], more: 0, canSeeSchedules: true } });
    render(<SaveHarness found={{ clashes: [], more: 2 }} />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("Settings updated successfully", {
      duration: 8_000, description: "2 shift overlaps with another branch to fix. Ask someone who manages schedules.",
    }));
  });
});

describe("savedSettingsToast", () => {
  it("is a plain message when nothing overlaps", () => {
    savedSettingsToast(undefined, true);
    savedSettingsToast({ clashes: [], more: 0 }, true);
    expect(mockToastSuccess).toHaveBeenNthCalledWith(1, "Settings updated successfully");
    expect(mockToastSuccess).toHaveBeenNthCalledWith(2, "Settings updated successfully");
  });

  it("links to the overlapping shifts on the Schedules page, in a new tab", () => {
    savedSettingsToast({ clashes: [clash], more: 24 }, true);
    const [message, options] = mockToastSuccess.mock.calls[0] as [string, { description: ReactElement }];
    expect(message).toBe("Settings updated successfully");
    render(options.description);
    const link = screen.getByRole("link", { name: /See the 25 shift overlaps on the Schedules page.*opens in a new tab/ });
    expect(link.getAttribute("href")).toBe("/dashboard/schedules");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("says who to ask, with no link, for someone who can't open the Schedules page", () => {
    savedSettingsToast({ clashes: [clash], more: 0 }, false);
    expect(mockToastSuccess).toHaveBeenCalledWith("Settings updated successfully", {
      duration: 8_000, description: "1 shift overlap with another branch to fix. Ask someone who manages schedules.",
    });
  });
});
