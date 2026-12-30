// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockUpdate = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
vi.mock("@/lib/actions/user", () => ({ updateStaffDetails: (...a: unknown[]) => mockUpdate(...a) }));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToastSuccess(...a), error: (...a: unknown[]) => mockToastError(...a) } }));

import { EditableStaffName, StaffContactCard, type EditablePerson } from "./staff-details-editor";

const emma: EditablePerson = { id: "emma", firstName: "Emma", lastName: "Wilson", email: "emma@example.test", phone: "+1234" };

beforeEach((): void => {
  vi.clearAllMocks();
  mockUpdate.mockResolvedValue({ success: true, data: { id: "emma" } });
});

// The first test pays for loading the form's components, which can pass 5s while the whole suite runs at once
describe("renaming someone on their profile", { timeout: 20_000 }, () => {
  it("saves only the half of the name that changed (someone else may have just changed the other), and says so", async () => {
    render(<EditableStaffName person={emma} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    fireEvent.change(screen.getByLabelText("Last name"), { target: { value: " Smith " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ id: "emma", lastName: "Smith" }));
    expect(mockToastSuccess).toHaveBeenCalledWith("Last name changed to Smith."); // only the half changed: the other may have changed meanwhile
  });

  it("judges what changed by the form as it opened, even if the page refreshed with someone else's edit meanwhile", async () => {
    const { rerender } = render(<EditableStaffName person={emma} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    rerender(<EditableStaffName person={{ ...emma, lastName: "Jones" }} canEdit />); // Bob renamed her meanwhile
    fireEvent.change(screen.getByLabelText("First name"), { target: { value: "Emily" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ id: "emma", firstName: "Emily" })); // Bob's "Jones" isn't undone
    expect(mockToastSuccess).toHaveBeenCalledWith("First name changed to Emily.");
  });

  it("won't save an empty name", () => {
    render(<EditableStaffName person={emma} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    fireEvent.change(screen.getByLabelText("First name"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("First and last name are both needed.");
  });

  it("Escape puts the name back without saving", () => {
    render(<EditableStaffName person={emma} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    fireEvent.keyDown(screen.getByLabelText("First name"), { key: "Escape" });
    expect(screen.getByRole("heading").textContent).toBe("Emma Wilson");
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("Escape doesn't close the form while it's saving (finishing would close a form reopened meanwhile)", async () => {
    let finish: (v: unknown) => void = () => {};
    mockUpdate.mockReturnValueOnce(new Promise((r) => { finish = r; }));
    render(<EditableStaffName person={emma} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    fireEvent.change(screen.getByLabelText("Last name"), { target: { value: "Smith" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    fireEvent.keyDown(screen.getByLabelText("First name"), { key: "Escape" });
    expect(screen.getByLabelText("First name")).toBeTruthy(); // still open
    finish({ success: true, data: { id: "emma" } });
    await waitFor(() => expect(screen.queryByLabelText("First name")).toBeNull());
  });

  it("tells screen readers both names are needed, and takes no typing while saving (it would be lost) but does after a refusal", async () => {
    let finish: (v: unknown) => void = () => {};
    mockUpdate.mockReturnValueOnce(new Promise((r) => { finish = r; }));
    render(<EditableStaffName person={emma} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    const last = screen.getByLabelText("Last name") as HTMLInputElement;
    expect(screen.getByLabelText("First name").getAttribute("aria-required")).toBe("true");
    expect(last.getAttribute("aria-required")).toBe("true");
    fireEvent.change(last, { target: { value: "Smith" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(last.readOnly).toBe(true));
    await userEvent.type(last, "Jones");
    expect(last.value).toBe("Smith");
    finish({ success: false, error: "Refused" });
    await waitFor(() => expect(last.readOnly).toBe(false));
  });

  it("offers no pencil to someone who can't edit them", () => {
    render(<EditableStaffName person={emma} canEdit={false} />);
    expect(screen.queryByRole("button", { name: "Edit name" })).toBeNull();
  });
});

describe("editing someone's contact details on their profile", () => {
  it("saves only the contact detail that changed, and says whose", async () => {
    render(<StaffContactCard person={emma} canEdit joined="November 7, 2026" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ id: "emma", phone: "" })); // the unchanged email isn't sent back
    expect(mockToastSuccess).toHaveBeenCalledWith("Emma Wilson's contact details were saved.");
  });

  it("sends back no contact detail someone else changed while the form was open", async () => {
    const { rerender } = render(<StaffContactCard person={emma} canEdit joined="November 7, 2026" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    rerender(<StaffContactCard person={{ ...emma, phone: "+9999" }} canEdit joined="November 7, 2026" />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "emma@new.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ id: "emma", email: "emma@new.test" }));
  });

  it("takes no typing in the contact details while they're saving", async () => {
    let finish: (v: unknown) => void = () => {};
    mockUpdate.mockReturnValueOnce(new Promise((r) => { finish = r; }));
    render(<StaffContactCard person={emma} canEdit joined="November 7, 2026" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const email = screen.getByLabelText("Email") as HTMLInputElement;
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(email.readOnly).toBe(true));
    expect((screen.getByLabelText("Phone") as HTMLInputElement).readOnly).toBe(true);
    await userEvent.type(email, "x");
    expect(email.value).toBe("emma@example.test");
    finish({ success: false, error: "Refused" });
    await waitFor(() => expect(email.readOnly).toBe(false));
  });

  it("keeps the form open and shows why when the save is refused", async () => {
    mockUpdate.mockResolvedValue({ success: false, error: "A user with this email already exists" });
    render(<StaffContactCard person={emma} canEdit joined="November 7, 2026" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "taken@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("A user with this email already exists"));
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("keeps the form open and says so when the connection drops while saving", async () => {
    mockUpdate.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<StaffContactCard person={emma} canEdit joined="November 7, 2026" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Couldn't reach the server. Check the connection and try again."));
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("closes without saving when nothing changed", () => {
    render(<StaffContactCard person={emma} canEdit joined="November 7, 2026" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(screen.getByText("emma@example.test")).toBeTruthy();
  });

  it("shows the details without Edit to someone who can't edit them", () => {
    render(<StaffContactCard person={{ ...emma, phone: null }} canEdit={false} joined="November 7, 2026" />);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByText("No phone number")).toBeTruthy();
    expect(screen.getByText("Joined November 7, 2026")).toBeTruthy();
  });
});
