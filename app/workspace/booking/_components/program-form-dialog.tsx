"use client";

import { useEffect, useId, useState } from "react";
import { useMutation } from "convex/react";
import { Controller, useForm } from "react-hook-form";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { z } from "zod";
import { toast } from "sonner";
import posthog from "@/lib/posthog-browser";
import { reportClientError } from "@/lib/observability/report-client-error";

import { useBookingView } from "./booking-sections";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getErrorMessage } from "@/lib/errors";
import { LINK_CODE_MAX_LENGTH } from "@/convex/lib/closerLinks";
import {
  ACTION_DIALOG,
  ACTION_FORM,
  ActionDialogFooter,
  ActionDialogHeader,
  CancelButton,
  FormRow,
  FormRows,
  SubmitButton,
  SubmitError,
} from "@/app/workspace/_components/action-dialog";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Sentinel for the "no default currency" option (Radix Select cannot use "").
const NONE_CURRENCY = "__none__";

const CURRENCY_OPTIONS = [
  { value: "USD", label: "USD \u2014 US Dollar" },
  { value: "EUR", label: "EUR \u2014 Euro" },
  { value: "GBP", label: "GBP \u2014 British Pound" },
  { value: "CAD", label: "CAD \u2014 Canadian Dollar" },
  { value: "AUD", label: "AUD \u2014 Australian Dollar" },
] as const;

// ---------------------------------------------------------------------------
// Zod schema — co-located per AGENTS.md § Form Patterns.
// ---------------------------------------------------------------------------

const programSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(80, "Name must be 80 characters or fewer"),
  description: z
    .string()
    .trim()
    .max(500, "Description must be 500 characters or fewer")
    .optional()
    .or(z.literal("")),
  defaultCurrency: z.string().optional(),
  linkCode: z
    .string()
    .trim()
    .max(LINK_CODE_MAX_LENGTH, `A code is ${LINK_CODE_MAX_LENGTH} characters or fewer`)
    .optional(),
});

type ProgramFormValues = z.infer<typeof programSchema>;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface ProgramFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  program?: {
    _id: Id<"tenantPrograms">;
    name: string;
    description?: string;
    defaultCurrency?: string;
    linkCode?: string;
  };
}

export function ProgramFormDialog({
  open,
  onOpenChange,
  program,
}: ProgramFormDialogProps) {
  const { provider } = useBookingView();
  const ids = useId();
  const isEdit = !!program;
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const upsertProgram = useMutation(
    api.tenantPrograms.mutations.upsertProgram,
  );

  // Do NOT pass an explicit generic — let the resolver infer the types
  // (per AGENTS.md § Form Patterns).
  const form = useForm({
    resolver: standardSchemaResolver(programSchema),
    defaultValues: {
      name: program?.name ?? "",
      description: program?.description ?? "",
      defaultCurrency: program?.defaultCurrency ?? NONE_CURRENCY,
      linkCode: program?.linkCode ?? "",
    },
  });

  // Clear any previous error each time the dialog opens.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSubmitError(null);
  }

  // Externally controlled dialog — reset form state whenever it re-opens so
  // the fields always match the currently-targeted program.
  useEffect(() => {
    if (open) {
      form.reset({
        name: program?.name ?? "",
        description: program?.description ?? "",
        defaultCurrency: program?.defaultCurrency ?? NONE_CURRENCY,
        linkCode: program?.linkCode ?? "",
      });
    }
  }, [open, program, form]);

  const onSubmit = async (values: ProgramFormValues) => {
    setSubmitError(null);
    setIsSubmitting(true);

    // Normalize the sentinel back to undefined before the mutation call.
    const defaultCurrency =
      values.defaultCurrency && values.defaultCurrency !== NONE_CURRENCY
        ? values.defaultCurrency
        : undefined;
    const description =
      values.description && values.description.trim().length > 0
        ? values.description.trim()
        : undefined;
    // Send the code only when it changed; left blank, a new program gets one
    // from its name and an existing one keeps its code.
    const linkCode = values.linkCode?.trim() ?? "";
    const linkCodeChanged = linkCode.length > 0 && linkCode !== (program?.linkCode ?? "");

    try {
      const programId = await upsertProgram({
        programId: program?._id,
        name: values.name.trim(),
        description,
        defaultCurrency,
        ...(linkCodeChanged ? { linkCode } : {}),
      });

      posthog.capture("program_saved", {
        action: isEdit ? "updated" : "created",
        programId,
      });

      toast.success(
        isEdit ? "Program updated" : "Program created",
      );
      onOpenChange(false);
    } catch (error) {
      const message =
        getErrorMessage(error, "Failed to save program");
      setSubmitError(message);
      reportClientError(error, { flow: "program_form_save" });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSubmitting) {
          onOpenChange(nextOpen);
        }
      }}
    >
      <DialogContent className={ACTION_DIALOG} showCloseButton={!isSubmitting}>
        <ActionDialogHeader
          title={program ? `Edit ${program.name}` : "New program"}
          description={
            isEdit
              ? "A new name also shows on this program's past payments."
              : "Programs group customers and payments, and appear in every payment dialog."
          }
        />

        <form onSubmit={form.handleSubmit(onSubmit)} className={ACTION_FORM}>
          <SubmitError>{submitError}</SubmitError>
          <FormRows>
            <Controller
              control={form.control}
              name="name"
              render={({ field, fieldState }) => (
                <FormRow label="Name" htmlFor={`${ids}-name`} invalid={fieldState.invalid} error={fieldState.error}>
                  <Input
                    {...field}
                    id={`${ids}-name`}
                    placeholder="e.g. Launchpad, Accelerator"
                    autoComplete="off"
                    aria-invalid={fieldState.invalid}
                    disabled={isSubmitting}
                  />
                </FormRow>
              )}
            />

            <Controller
              control={form.control}
              name="description"
              render={({ field, fieldState }) => (
                <FormRow
                  label="Description"
                  htmlFor={`${ids}-description`}
                  invalid={fieldState.invalid}
                  error={fieldState.error}
                  description="Optional. Only admins see it."
                >
                  <Textarea
                    {...field}
                    id={`${ids}-description`}
                    rows={3}
                    placeholder="Describe the program"
                    aria-invalid={fieldState.invalid}
                    disabled={isSubmitting}
                  />
                </FormRow>
              )}
            />

            <Controller
              control={form.control}
              name="defaultCurrency"
              render={({ field, fieldState }) => (
                <FormRow
                  label="Default currency"
                  htmlFor={`${ids}-currency`}
                  invalid={fieldState.invalid}
                  error={fieldState.error}
                  description="Pre-fills new payments and customer records. Leave as None to choose per payment."
                >
                  <Select
                    value={field.value ?? NONE_CURRENCY}
                    onValueChange={field.onChange}
                    disabled={isSubmitting}
                  >
                    <SelectTrigger id={`${ids}-currency`} aria-invalid={fieldState.invalid} className="w-full">
                      <SelectValue placeholder="None" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE_CURRENCY}>None</SelectItem>
                      {CURRENCY_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </FormRow>
              )}
            />

            <Controller
              control={form.control}
              name="linkCode"
              render={({ field, fieldState }) => (
                <FormRow
                  label="Link code"
                  htmlFor={`${ids}-link-code`}
                  invalid={fieldState.invalid}
                  error={fieldState.error}
                  description={
                    (provider === "calvana"
                      ? "Personal links for a fixed program send this as utm_content. Direct calls skip this code."
                      : "Closer links send this as utm_content.") +
                    (program?.linkCode
                      ? " Calendly links with the old code will book without a program if you change it."
                      : program
                        ? " This is optional."
                        : " Leave it blank to generate a code from the name.")
                  }
                >
                  <Input
                    {...field}
                    id={`${ids}-link-code`}
                    placeholder="e.g. accelerator"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={LINK_CODE_MAX_LENGTH}
                    className="font-mono"
                    translate="no"
                    aria-invalid={fieldState.invalid}
                    disabled={isSubmitting}
                  />
                </FormRow>
              )}
            />
          </FormRows>

          <ActionDialogFooter>
            <CancelButton onClick={() => onOpenChange(false)} disabled={isSubmitting} />
            <SubmitButton pending={isSubmitting} pendingLabel={isEdit ? "Saving…" : "Creating…"}>
              {isEdit ? "Save program" : "Create program"}
            </SubmitButton>
          </ActionDialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type ProgramIdentity = { _id: Id<"tenantPrograms">; name: string };

export function useRestoreProgram() {
  const restoreProgram = useMutation(api.tenantPrograms.mutations.restoreProgram);

  return async function restore(program: ProgramIdentity) {
    try {
      await restoreProgram({ programId: program._id });
      posthog.capture("program_restored", { programId: program._id });
      toast.success(`${program.name} restored`);
    } catch (error) {
      reportClientError(error, { flow: "booking_program_restore" });
      toast.error(getErrorMessage(error, "Couldn't restore this program."));
    }
  };
}

export function ArchiveProgramDialog({ program, onDone }: { program: ProgramIdentity | null; onDone: () => void }) {
  const archiveProgram = useMutation(api.tenantPrograms.mutations.archiveProgram);
  const restoreProgram = useMutation(api.tenantPrograms.mutations.restoreProgram);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    if (!program) return;
    const programId = program._id;
    setBusy(true);
    try {
      await archiveProgram({ programId });
      posthog.capture("program_archived", { programId });
      toast.success(`${program.name} archived`, {
        description: "Existing payments and reports keep this program.",
        action: {
          label: "Undo",
          onClick: () => {
            restoreProgram({ programId }).catch((error: unknown) => {
              reportClientError(error, { flow: "booking_program_archive_undo" });
              toast.error(getErrorMessage(error, "Couldn't undo that change."));
            });
          },
        },
      });
      onDone();
    } catch (error) {
      reportClientError(error, { flow: "booking_program_archive" });
      toast.error(getErrorMessage(error, "Couldn't archive this program."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AlertDialog open={program !== null} onOpenChange={(open) => !open && onDone()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Archive {program?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            This affects both schedulers. Links for this program will stop working in the portal, and Calvana
            forms using it will need a new assignment. Existing payments and reports keep the program.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            Archive
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
