"use client";

import { useId, useState } from "react";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { XIcon } from "lucide-react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { normalizeEmail } from "@/convex/lib/normalization";
import { CARD, CardHead } from "@/app/workspace/team/_components/team-ui";
import { IntegrationCardSkeleton } from "@/app/workspace/settings/_components/settings-skeleton";
import { NoteLine } from "@/app/workspace/settings/_components/settings-ui";
import { TranslatableText } from "@/components/translatable-text";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { getErrorMessage } from "@/lib/errors";

type Entry = FunctionReturnType<typeof api.fathom.nonSales.list>["entries"][number];
type Kind = Entry["kind"];

// The server's limits (convex/fathom/nonSales.ts), checked here first so a typo is caught in place.
const MAX_ENTRIES = 100;
const MIN_LABEL_LENGTH = 3;
const MAX_LABEL_LENGTH = 200;

const KINDS: { value: Kind; label: string; placeholder: string }[] = [
  { value: "email", label: "Email", placeholder: "name@example.com" },
  { value: "label", label: "Zoom name", placeholder: "Name as Zoom shows it" },
];

const collapse = (value: string) => value.trim().replace(/\s+/g, " ");

const entrySchema = z
  .object({ kind: z.enum(["email", "label"]), value: z.string() })
  .superRefine(({ kind, value }, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", path: ["value"], message });
    if (kind === "email") {
      if (!normalizeEmail(value)) issue("Enter a valid email address.");
      return;
    }
    const label = collapse(value);
    if (label === "") issue("Enter a Zoom name.");
    else if (label.length < MIN_LABEL_LENGTH) issue(`A Zoom name needs at least ${MIN_LABEL_LENGTH} characters.`);
    else if (label.length > MAX_LABEL_LENGTH) issue(`A Zoom name can have at most ${MAX_LABEL_LENGTH} characters.`);
  });

const sameEntry = (a: Entry, b: Entry) => a.kind === b.kind && a.value.toLowerCase() === b.value.toLowerCase();

/**
 * Contacts whose calls are never sales calls, such as a coach or an
 * accountant. An admin types each one; nothing is added automatically.
 * Every add or remove saves the whole list against the revision shown, so a
 * second admin's change is never overwritten.
 */
export function FathomNonSalesCard() {
  const list = useQuery(api.fathom.nonSales.list, {});
  const save = useMutation(api.fathom.nonSales.save);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const form = useForm({
    resolver: standardSchemaResolver(entrySchema),
    defaultValues: { kind: "email" as Kind, value: "" },
  });
  const kind = useWatch({ control: form.control, name: "kind" });

  if (!list) return <IntegrationCardSkeleton label="Loading the never-a-sales-call list" groups={[2, 1]} />;
  const { entries, revision } = list;
  const full = entries.length >= MAX_ENTRIES;

  async function write(next: Entry[], failure: string) {
    setBusy(true);
    try {
      await save({ entries: next, expectedRevision: revision });
      return true;
    } catch (error) {
      toast.error(getErrorMessage(error, failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const add = form.handleSubmit(async (values) => {
    if (busy) return;
    const entry: Entry = {
      kind: values.kind,
      value: values.kind === "email" ? (normalizeEmail(values.value) ?? values.value) : collapse(values.value),
    };
    if (entries.some((existing) => sameEntry(existing, entry))) {
      form.setError("value", { message: "Already on the list." });
      return;
    }
    if (await write([...entries, entry], "Couldn't add this contact.")) {
      form.reset({ kind: values.kind, value: "" });
      form.setFocus("value");
    }
  });

  async function remove(index: number) {
    if (busy) return;
    if (await write(entries.filter((_, at) => at !== index), "Couldn't remove this contact.")) form.setFocus("value");
  }

  const option = KINDS.find((k) => k.value === kind) ?? KINDS[0];

  return (
    <section aria-label="Never a sales call" className={CARD}>
      <CardHead title="Never a sales call" meta={`${entries.length} of ${MAX_ENTRIES}`} />
      <div className="flex flex-col gap-1.5 border-b border-border px-4 py-2.5">
        <NoteLine>
          A recording is set aside only when everyone who spoke besides the closer is on this list. Set-aside
          recordings can be reopened from Recordings.
        </NoteLine>
        <NoteLine>A Zoom name must match the name Zoom shows exactly.</NoteLine>
        {list && !list.inUse ? (
          <NoteLine>Not in use yet. You can build the list now; it starts setting recordings aside once it is switched on.</NoteLine>
        ) : null}
      </div>
      {entries.length === 0 ? (
        <p className="border-b border-border px-4 py-2.5 text-[13px] text-muted-foreground">
          No contacts yet. Nothing is added here automatically.
        </p>
      ) : (
        <ul aria-label="Contacts on the list" className="divide-y divide-border border-b border-border">
          {entries.map((entry, index) => (
            <li key={`${entry.kind}:${entry.value}`} className="flex min-h-9 items-center gap-3 px-4 py-1">
              <span className="w-[4.5rem] shrink-0 text-[13px] text-muted-foreground">
                {entry.kind === "email" ? "Email" : "Zoom name"}
              </span>
              <span className="min-w-0 flex-1 truncate text-sm" title={entry.value}>
                {entry.value}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="-mr-1.5 shrink-0"
                disabled={busy}
                aria-label={`Remove ${entry.value}`}
                onClick={() => void remove(index)}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={(event) => void add(event)} noValidate className="px-4 py-3">
        <Controller
          control={form.control}
          name="value"
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid || undefined} className="gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLabel htmlFor={`${id}-value`} className="text-[13px] font-medium">
                  Add a contact
                </FieldLabel>
                <Controller
                  control={form.control}
                  name="kind"
                  render={({ field: kindField }) => (
                    <ToggleGroup
                      type="single"
                      size="sm"
                      variant="outline"
                      value={kindField.value}
                      onValueChange={(next) => {
                        if (!next) return;
                        kindField.onChange(next as Kind);
                        form.clearErrors("value");
                      }}
                      aria-label="Kind of contact"
                    >
                      {KINDS.map((k) => (
                        <ToggleGroupItem key={k.value} value={k.value} className="px-2.5 text-[13px]">
                          {k.label}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  )}
                />
              </div>
              <div className="flex gap-2">
                <Input
                  {...field}
                  id={`${id}-value`}
                  type={kind === "email" ? "email" : "text"}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={option.placeholder}
                  aria-invalid={fieldState.invalid}
                  disabled={full}
                  className="min-w-0 flex-1"
                />
                <Button type="submit" disabled={busy || full}>
                  {busy ? <Spinner /> : null}
                  <TranslatableText>Add</TranslatableText>
                </Button>
              </div>
              {full ? (
                <NoteLine>The list is full. Remove a contact to add another.</NoteLine>
              ) : (
                <FieldError className="text-[13px]" errors={[fieldState.error]} />
              )}
            </Field>
          )}
        />
      </form>
    </section>
  );
}
