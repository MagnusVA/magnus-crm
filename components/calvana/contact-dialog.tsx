"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useAction } from "convex/react";
import { ConvexError } from "convex/values";
import { CircleAlertIcon, CircleCheckIcon, ContactRoundIcon, RefreshCwIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { TranslatableText } from "@/components/translatable-text";

type Note = { id: string; content: string; author: string | null; at: string };
type Page = {
  generation: number;
  updatedAt: string;
  canEdit: boolean;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  spam: boolean;
  notes: Note[];
  next: string | null;
};
type Key = "firstName" | "lastName" | "email" | "phone";
type Change =
  | { type: "note"; content: string }
  | { type: "contact"; firstName?: string; lastName?: string; email?: string; phone?: string };
type Loaded = { request: number; page: Page } | { request: number; error: string };
type Sending = { phase: "idle" | "sending" } | { phase: "failed"; message: string };
type Mode = { kind: "view" } | { kind: "contact" | "note"; base: Page };

const FIELDS: { key: Key; label: string; max: number; type: string; hint?: string }[] = [
  { key: "firstName", label: "First name", max: 50, type: "text" },
  { key: "lastName", label: "Last name", max: 50, type: "text" },
  { key: "email", label: "Email", max: 254, type: "email" },
  { key: "phone", label: "Phone", max: 32, type: "tel", hint: "International format, like +14155550123." },
];
const NOTE_MAX = 3000;
const PHONE = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Reads, and for allowed users edits, the Calvana contact behind a meeting.
 * Everything it loads lives only while the dialog is open. It changes nothing
 * in Magnus; Calvana gets only the fields or note the user confirms.
 */
export function CalvanaContactDialog({ meetingId }: { meetingId: Id<"meetings"> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          <ContactRoundIcon data-icon="inline-start" />
          Contact &amp; notes
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl"
        showCloseButton={!busy}
      >
        {/* Unmounted on close, so nothing loaded survives it and late responses go nowhere. */}
        {open ? <ContactPanel meetingId={meetingId} setBusy={setBusy} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function ContactPanel({
  meetingId,
  setBusy,
}: {
  meetingId: Id<"meetings">;
  setBusy: (busy: boolean) => void;
}) {
  const read = useAction(api.calvana.contacts.read);
  const write = useAction(api.calvana.contacts.write);
  const [request, setRequest] = useState(1);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const [notice, setNotice] = useState<"sent" | "uncertain" | "changed" | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: "view" });
  const [sending, setSending] = useState<Sending>({ phase: "idle" });
  // One request ID per confirmed change. Trying the same change again keeps
  // it, so Calvana can't apply it twice; any other change gets a new one.
  const intent = useRef<{ key: string; requestId: string } | null>(null);

  useEffect(() => {
    let current = true;
    read({ meetingId }).then(
      (page: Page) => {
        if (current) setLoaded({ request, page });
      },
      (error: unknown) => {
        if (current)
          setLoaded({ request, error: errorText(error, "Magnus couldn't load this contact from Calvana.") });
      },
    );
    return () => {
      current = false;
    };
  }, [read, meetingId, request]);

  // The request on screen now, so a page that arrives after a refresh is dropped.
  const latest = useRef(request);
  useEffect(() => {
    latest.current = request;
  }, [request]);

  const refreshing = loaded?.request !== request;
  const page = loaded && "page" in loaded ? loaded.page : null;

  const refresh = () => {
    setMore("idle");
    setRequest((value) => value + 1);
  };

  const loadMore = (base: Page, token: number) => {
    if (!base.next || more === "loading") return;
    setMore("loading");
    read({ meetingId, cursor: base.next }).then(
      (next: Page) => {
        if (next.generation !== base.generation || next.updatedAt !== base.updatedAt) {
          // The contact changed in Calvana between pages. Start over rather than mix versions.
          if (latest.current !== token) return;
          setNotice("changed");
          refresh();
          return;
        }
        setLoaded((prev) => {
          if (!prev || prev.request !== token || !("page" in prev) || prev.page.next !== base.next)
            return prev;
          const seen = new Set(prev.page.notes.map((note) => note.id));
          return {
            request: token,
            page: {
              ...prev.page,
              notes: [...prev.page.notes, ...next.notes.filter((note) => !seen.has(note.id))],
              next: next.next,
            },
          };
        });
        if (latest.current === token) setMore("idle");
      },
      () => {
        if (latest.current === token) setMore("failed");
      },
    );
  };

  const submit = async (change: Change, base: Page) => {
    if (sending.phase === "sending") return;
    const key = JSON.stringify([change, base.generation, base.updatedAt]);
    if (intent.current?.key !== key) intent.current = { key, requestId: crypto.randomUUID() };
    setSending({ phase: "sending" });
    setBusy(true);
    try {
      const result: { status: "sent" | "uncertain" } = await write({
        meetingId,
        generation: base.generation,
        updatedAt: base.updatedAt,
        requestId: intent.current.requestId,
        change,
      });
      setSending({ phase: "idle" });
      setMode({ kind: "view" });
      if (result.status === "sent") {
        intent.current = null;
        setNotice("sent");
        refresh();
      } else {
        // Never resend on our own. The ID stays, so a deliberate identical retry can't double up.
        setNotice("uncertain");
      }
    } catch (error) {
      setSending({
        phase: "failed",
        message: errorText(
          error,
          "Calvana didn't confirm this change. Trying again sends the same request, so it won't apply twice.",
        ),
      });
    } finally {
      setBusy(false);
    }
  };

  const cancelEdit = () => {
    setSending({ phase: "idle" });
    setMode({ kind: "view" });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Contact &amp; notes</DialogTitle>
        <DialogDescription>
          From Calvana, for this meeting&apos;s prospect. Closing this window clears what it loaded.
        </DialogDescription>
      </DialogHeader>

      {notice === "sent" ? (
        <Alert>
          <CircleCheckIcon />
          <AlertTitle>Sent to Calvana</AlertTitle>
          <AlertDescription>
            Calvana accepted the change. What you see below is reloaded from Calvana.
          </AlertDescription>
        </Alert>
      ) : notice === "uncertain" ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>Calvana didn&apos;t confirm the change</AlertTitle>
          <AlertDescription>
            It may or may not have been saved. Check the contact in Calvana before trying again. Magnus
            won&apos;t send it again on its own.
          </AlertDescription>
        </Alert>
      ) : notice === "changed" ? (
        <Alert>
          <CircleAlertIcon />
          <AlertTitle>Contact changed in Calvana</AlertTitle>
          <AlertDescription>
            It changed while notes were loading, so Magnus reloaded it from the start.
          </AlertDescription>
        </Alert>
      ) : null}

      {mode.kind === "contact" ? (
        <ContactEditor
          base={mode.base}
          sending={sending}
          onCancel={cancelEdit}
          onSubmit={(change) => void submit(change, mode.base)}
        />
      ) : mode.kind === "note" ? (
        <NoteEditor
          sending={sending}
          onCancel={cancelEdit}
          onSubmit={(change) => void submit(change, mode.base)}
        />
      ) : !loaded || (refreshing && !page) ? (
        <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading contact">
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : "error" in loaded ? (
        <>
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertTitle>Couldn&apos;t load the contact</AlertTitle>
            <AlertDescription>{loaded.error}</AlertDescription>
          </Alert>
          <DialogFooter>
            <Button variant="outline" onClick={refresh} disabled={refreshing}>
              {refreshing ? <Spinner data-icon="inline-start" /> : null}
              <TranslatableText>{refreshing ? "Loading…" : "Try again"}</TranslatableText>
            </Button>
          </DialogFooter>
        </>
      ) : (
        <ContactView
          page={loaded.page}
          refreshing={refreshing}
          more={more}
          onRefresh={() => {
            setNotice(null);
            refresh();
          }}
          onMore={() => loadMore(loaded.page, loaded.request)}
          onEdit={(kind) => {
            setNotice(null);
            setSending({ phase: "idle" });
            setMode({ kind, base: loaded.page });
          }}
        />
      )}
    </>
  );
}

function ContactView({
  page,
  refreshing,
  more,
  onRefresh,
  onMore,
  onEdit,
}: {
  page: Page;
  refreshing: boolean;
  more: "idle" | "loading" | "failed";
  onRefresh: () => void;
  onMore: () => void;
  onEdit: (kind: "contact" | "note") => void;
}) {
  const notes = [...page.notes].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return (
    <>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
        {FIELDS.map((field) => (
          <div key={field.key} className="contents">
            <dt className="text-muted-foreground">{field.label}</dt>
            <dd className="min-w-0 break-words">
              {page[field.key] || <span className="text-muted-foreground">Not set</span>}
            </dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {page.spam ? <Badge variant="destructive">Marked as spam in Calvana</Badge> : null}
        <span>Updated in Calvana {when(page.updatedAt)}</span>
      </div>

      <section className="flex flex-col gap-2" aria-label="Notes in Calvana">
        <h3 className="font-medium">Notes in Calvana</h3>
        {notes.length === 0 ? (
          <p className="text-muted-foreground">No notes yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {notes.map((note) => (
              <li key={note.id} className="rounded-lg border p-3">
                <p className="text-xs text-muted-foreground">
                  {note.author ?? "Unknown author"} · {when(note.at)}
                </p>
                <p className="mt-1 whitespace-pre-wrap break-words">{note.content}</p>
              </li>
            ))}
          </ul>
        )}
        {more === "failed" ? <p className="text-destructive">Couldn&apos;t load more notes.</p> : null}
        {page.next ? (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onClick={onMore}
            disabled={more === "loading" || refreshing}
          >
            {more === "loading" ? <Spinner data-icon="inline-start" /> : null}
            <TranslatableText>
              {more === "loading"
                ? "Loading notes…"
                : more === "failed"
                  ? "Try loading more again"
                  : "Load older notes"}
            </TranslatableText>
          </Button>
        ) : null}
      </section>

      <DialogFooter>
        <Button variant="outline" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
          <TranslatableText>{refreshing ? "Refreshing…" : "Refresh"}</TranslatableText>
        </Button>
        {page.canEdit ? (
          <>
            <Button variant="outline" onClick={() => onEdit("contact")} disabled={refreshing}>
              Edit contact
            </Button>
            <Button onClick={() => onEdit("note")} disabled={refreshing}>
              Add note
            </Button>
          </>
        ) : null}
      </DialogFooter>
    </>
  );
}

const SCOPE =
  "Other CRM contacts linked to this person in Calvana may update too. The prospect isn't notified, and nothing changes in Magnus.";

function ContactEditor({
  base,
  sending,
  onCancel,
  onSubmit,
}: {
  base: Page;
  sending: Sending;
  onCancel: () => void;
  onSubmit: (change: Change) => void;
}) {
  const ids = useId();
  const [draft, setDraft] = useState(
    () =>
      Object.fromEntries(FIELDS.map((field) => [field.key, { on: false, value: base[field.key] }])) as Record<
        Key,
        { on: boolean; value: string }
      >,
  );
  const [review, setReview] = useState(false);
  const busy = sending.phase === "sending";

  const errors: Partial<Record<Key, string>> = {};
  const change: Extract<Change, { type: "contact" }> = { type: "contact" };
  const rows: [string, string, string][] = [];
  for (const field of FIELDS) {
    const entry = draft[field.key];
    if (!entry.on) continue;
    const value = normalize(field.key, entry.value);
    const problem = check(field.key, value);
    if (problem) errors[field.key] = problem;
    else if (value !== base[field.key]) {
      change[field.key] = value;
      rows.push([field.label, base[field.key], value]);
    }
  }
  const invalid = Object.keys(errors).length > 0;

  if (review) {
    return (
      <>
        <p>Only these fields go to Calvana:</p>
        <dl className="flex flex-col gap-2">
          {rows.map(([label, before, after]) => (
            <div key={label} className="rounded-lg border p-3">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="break-words">
                <span className="text-muted-foreground line-through">{before || "Not set"}</span> →{" "}
                {after || "Cleared"}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-muted-foreground">{SCOPE}</p>
        <Failure sending={sending} />
        <DialogFooter>
          <Button variant="outline" onClick={() => setReview(false)} disabled={busy}>
            Back
          </Button>
          <Button onClick={() => onSubmit(change)} disabled={busy}>
            {busy ? <Spinner data-icon="inline-start" /> : null}
            <TranslatableText>
              {busy ? "Sending to Calvana…" : sending.phase === "failed" ? "Try again" : "Confirm and send"}
            </TranslatableText>
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid && rows.length > 0) setReview(true);
      }}
    >
      <p className="text-muted-foreground">
        Tick each field you want to change. Unticked fields stay as they are in Calvana.
      </p>
      <FieldGroup>
        {FIELDS.map((field) => {
          const entry = draft[field.key];
          const error = errors[field.key];
          const set = (next: Partial<typeof entry>) =>
            setDraft((prev) => ({ ...prev, [field.key]: { ...prev[field.key], ...next } }));
          return (
            <Field key={field.key} data-invalid={error ? true : undefined}>
              <div className="flex items-center gap-2">
                <Checkbox
                  id={`${ids}-${field.key}-on`}
                  checked={entry.on}
                  onCheckedChange={(checked) => set({ on: checked === true, value: base[field.key] })}
                  aria-label={`Change ${field.label.toLowerCase()}`}
                />
                <FieldLabel htmlFor={`${ids}-${field.key}`}>{field.label}</FieldLabel>
              </div>
              <Input
                id={`${ids}-${field.key}`}
                type={field.type}
                value={entry.value}
                disabled={!entry.on}
                maxLength={field.max}
                aria-invalid={error ? true : undefined}
                onChange={(event) => set({ value: event.target.value })}
              />
              {field.hint ? <FieldDescription>{field.hint}</FieldDescription> : null}
              {error ? <FieldError>{error}</FieldError> : null}
            </Field>
          );
        })}
      </FieldGroup>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={invalid || rows.length === 0}>
          Review change
        </Button>
      </DialogFooter>
    </form>
  );
}

function NoteEditor({
  sending,
  onCancel,
  onSubmit,
}: {
  sending: Sending;
  onCancel: () => void;
  onSubmit: (change: Change) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [review, setReview] = useState(false);
  const busy = sending.phase === "sending";
  const content = text.trim();
  const tooLong = content.length > NOTE_MAX;

  if (review) {
    return (
      <>
        <p>Only this note goes to Calvana:</p>
        <p className="rounded-lg border p-3 whitespace-pre-wrap break-words">{content}</p>
        <p className="text-muted-foreground">
          Calvana users can read it; it isn&apos;t a private Magnus note. {SCOPE}
        </p>
        <Failure sending={sending} />
        <DialogFooter>
          <Button variant="outline" onClick={() => setReview(false)} disabled={busy}>
            Back
          </Button>
          <Button onClick={() => onSubmit({ type: "note", content })} disabled={busy}>
            {busy ? <Spinner data-icon="inline-start" /> : null}
            <TranslatableText>
              {busy
                ? "Sending to Calvana…"
                : sending.phase === "failed"
                  ? "Try again"
                  : "Confirm and add note"}
            </TranslatableText>
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (content && !tooLong) setReview(true);
      }}
    >
      <Field data-invalid={tooLong ? true : undefined}>
        <FieldLabel htmlFor={id}>New note in Calvana</FieldLabel>
        <Textarea
          id={id}
          value={text}
          rows={6}
          aria-invalid={tooLong ? true : undefined}
          onChange={(event) => setText(event.target.value)}
        />
        <FieldDescription>
          {content.length} / {NOTE_MAX} characters
        </FieldDescription>
        {tooLong ? <FieldError>Notes can be at most {NOTE_MAX} characters.</FieldError> : null}
      </Field>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!content || tooLong}>
          Review note
        </Button>
      </DialogFooter>
    </form>
  );
}

function Failure({ sending }: { sending: Sending }) {
  if (sending.phase !== "failed") return null;
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>Calvana didn&apos;t confirm this change</AlertTitle>
      <AlertDescription>{sending.message}</AlertDescription>
    </Alert>
  );
}

// ---------------------------------------------------------------- helpers

function normalize(key: Key, value: string) {
  const trimmed = value.trim();
  return key === "phone" ? trimmed.replace(/[\s().-]/g, "") : trimmed;
}

function check(key: Key, value: string): string | null {
  if (key === "email") {
    if (!value) return "Enter an email address. Calvana can't clear it.";
    if (value.length > 254) return "Email can be at most 254 characters.";
    return EMAIL.test(value) ? null : "Enter a valid email address.";
  }
  if (key === "phone")
    return !value || PHONE.test(value)
      ? null
      : "Use international format: + and the country code, 8 to 16 characters in all.";
  return value.length > 50 ? "Names can be at most 50 characters." : null;
}

/** The backend's own words for an expected failure, or a plain fallback. Never the raw error. */
function errorText(error: unknown, fallback: string) {
  if (!(error instanceof ConvexError)) return fallback;
  const data: unknown = error.data;
  if (typeof data === "string" && data) return data;
  if (typeof data === "object" && data !== null && "message" in data && typeof data.message === "string")
    return data.message;
  return fallback;
}

function when(at: string) {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return "at an unknown time";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(time);
}
