// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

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
  it("saves the new name with everything else unchanged, and says so", async () => {
    render(<EditableStaffName person={emma} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    fireEvent.change(screen.getByLabelText("Last name"), { target: { value: " Smith " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ id: "emma", firstName: "Emma", lastName: "Smith" }));
    expect(mockToastSuccess).toHaveBeenCalledWith("Name changed to Emma Smith.");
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

  it("offers no pencil to someone who can't edit them", () => {
    render(<EditableStaffName person={emma} canEdit={false} />);
    expect(screen.queryByRole("button", { name: "Edit name" })).toBeNull();
  });
});

describe("editing someone's contact details on their profile", () => {
  it("saves the email and phone, and says whose", async () => {
    render(<StaffContactCard person={emma} canEdit joined="November 7, 2026" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ email: "emma@example.test", phone: "" })));
    expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty("role");
    expect(mockToastSuccess).toHaveBeenCalledWith("Emma Wilson's contact details were saved.");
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
