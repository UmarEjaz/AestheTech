"use client";

import { useRef, useState, useTransition, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import { Calendar, Check, Loader2, Mail, Pencil, Phone, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateStaffDetails } from "@/lib/actions/user";
// Shown to touch screens always; on a mouse, when the box is hovered or the button is focused
import { REVEAL_ON_HOVER } from "./reveal-on-hover";
import { orOffline } from "@/lib/types";

/** The person as the profile shows them; edits save straight from the profile. */
export interface EditablePerson {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
}

type Details = Pick<EditablePerson, "firstName" | "lastName" | "email" | "phone">;

/** Saves a change to the person's details, says what changed, and shows the saved values. */
function useSaveDetails(person: EditablePerson): { save: (changes: Partial<Details>, done: string, onSaved: () => void) => void; isPending: boolean } {
  const [isPending, startTransition] = useTransition();
  function save(changes: Partial<Details>, done: string, onSaved: () => void): void {
    startTransition(async () => {
      // Only what this editor changed, so a save from the other editor at the same time isn't undone
      const { phone, ...rest } = changes;
      const result = await orOffline(updateStaffDetails({ id: person.id, ...rest, ...(phone !== undefined && { phone: phone ?? "" }) }));
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      toast.success(done);
      onSaved(); // the save refreshes the profile itself
    });
  }
  return { save, isPending };
}

/** Save and Cancel as small icon buttons, for editing in place. */
function SaveCancel({ isPending, onCancel }: { isPending: boolean; onCancel: () => void }): ReactElement {
  return (
    <div className="flex gap-1">
      <Button type="submit" size="icon" className="h-9 w-9" disabled={isPending} aria-label="Save">
        {isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
      </Button>
      <Button type="button" size="icon" variant="outline" className="h-9 w-9" disabled={isPending} onClick={onCancel} aria-label="Cancel">
        <X className="h-4 w-4" />
      </Button>
    </div>
  );
}

/** The profile's heading: the person's name, with a pencil to rename them in place. */
export function EditableStaffName({ person, canEdit }: { person: EditablePerson; canEdit: boolean }): ReactElement {
  const [editing, setEditing] = useState(false);
  const [firstName, setFirstName] = useState(person.firstName);
  const [lastName, setLastName] = useState(person.lastName);
  const { save, isPending } = useSaveDetails(person);
  const opened = useRef(person); // the name as it was when the form opened: the page may refresh meanwhile

  function start(): void {
    opened.current = person;
    setFirstName(person.firstName);
    setLastName(person.lastName);
    setEditing(true);
  }
  function submit(e: FormEvent): void {
    e.preventDefault();
    const first = firstName.trim();
    const last = lastName.trim();
    if (!first || !last) {
      toast.error("First and last name are both needed.");
      return;
    }
    const was = opened.current;
    if (first === was.firstName && last === was.lastName) {
      setEditing(false);
      return;
    }
    // Only the half that changed from when the form opened, so a change someone else made to the other isn't undone
    save({ ...(first !== was.firstName && { firstName: first }), ...(last !== was.lastName && { lastName: last }) }, first === was.firstName ? `Last name changed to ${last}.` : last === was.lastName ? `First name changed to ${first}.` : `Name changed to ${first} ${last}.`, () => setEditing(false));
  }
  const cancelOnEscape = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && !isPending) setEditing(false); // not mid-save: it would close the form after reopening
  };

  if (!editing) {
    return (
      // The pencil floats just above the end of the name, so the next-person arrow can sit right after the name.
      <div className="group relative w-fit">
        <h1 className="text-3xl font-bold">
          {person.firstName} {person.lastName}
        </h1>
        {canEdit && (
          <Button variant="ghost" size="icon" className={`absolute bottom-full right-0 h-6 w-6 ${REVEAL_ON_HOVER}`} onClick={start} aria-label="Edit name">
            <Pencil className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    );
  }
  return (
    <form onSubmit={submit} onKeyDown={cancelOnEscape} className="flex flex-wrap items-center gap-2">
      <Input aria-label="First name" aria-required="true" readOnly={isPending} value={firstName} onChange={(e) => setFirstName(e.target.value)} className="w-40" maxLength={50} autoFocus />
      <Input aria-label="Last name" aria-required="true" readOnly={isPending} value={lastName} onChange={(e) => setLastName(e.target.value)} className="w-40" maxLength={50} />
      <SaveCancel isPending={isPending} onCancel={() => setEditing(false)} />
    </form>
  );
}

/** The profile's Contact Information box, with Edit to change the email and phone in place. */
export function StaffContactCard({ person, canEdit, joined }: { person: EditablePerson; canEdit: boolean; joined: string }): ReactElement {
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState(person.email);
  const [phone, setPhone] = useState(person.phone ?? "");
  const { save, isPending } = useSaveDetails(person);
  const name = `${person.firstName} ${person.lastName}`;
  const opened = useRef(person); // as in the name editor

  function start(): void {
    opened.current = person;
    setEmail(person.email);
    setPhone(person.phone ?? "");
    setEditing(true);
  }
  function submit(e: FormEvent): void {
    e.preventDefault();
    const nextEmail = email.trim();
    const nextPhone = phone.trim();
    const was = opened.current;
    if (nextEmail === was.email && nextPhone === (was.phone ?? "")) {
      setEditing(false);
      return;
    }
    // Only what changed from when the form opened (see the name editor)
    save({ ...(nextEmail !== was.email && { email: nextEmail }), ...(nextPhone !== (was.phone ?? "") && { phone: nextPhone || null }) }, `${name}'s contact details were saved.`, () => setEditing(false));
  }

  return (
    <Card className="group">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base">Contact Information</CardTitle>
        {canEdit && !editing && (
          <Button variant="outline" size="sm" className={`h-8 ${REVEAL_ON_HOVER}`} onClick={start}>
            <Pencil className="mr-1.5 h-3.5 w-3.5" />
            Edit
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {editing ? (
          <form onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && !isPending && setEditing(false)} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="contact-email" className="text-xs text-muted-foreground">Email</Label>
              <Input id="contact-email" type="email" readOnly={isPending} value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="contact-phone" className="text-xs text-muted-foreground">Phone</Label>
              <Input id="contact-phone" readOnly={isPending} value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={20} placeholder="+1 (555) 123-4567" />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setEditing(false)} disabled={isPending}>Cancel</Button>
              <Button type="submit" size="sm" disabled={isPending}>
                {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Save
              </Button>
            </div>
          </form>
        ) : (
          <>
            <div className="flex items-center gap-2 text-sm">
              <Mail className="h-4 w-4 text-muted-foreground" />
              <span>{person.email}</span>
            </div>
            <div className="flex items-center gap-2 text-sm">
              <Phone className="h-4 w-4 text-muted-foreground" />
              <span className={person.phone ? undefined : "text-muted-foreground"}>{person.phone || "No phone number"}</span>
            </div>
          </>
        )}
        <div className="flex items-center gap-2 text-sm">
          <Calendar className="h-4 w-4 text-muted-foreground" />
          <span>Joined {joined}</span>
        </div>
      </CardContent>
    </Card>
  );
}
