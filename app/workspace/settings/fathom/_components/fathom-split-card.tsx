"use client";

import { useId, useState } from "react";
import dynamic from "next/dynamic";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { ConfirmRequest } from "@/app/workspace/pipeline/call-insights/_components/confirm-dialog";
import { CARD, CardHead } from "@/app/workspace/team/_components/team-ui";
import { IntegrationCardSkeleton } from "@/app/workspace/settings/_components/settings-skeleton";
import { FACT_FIGURE, Fact, Facts, NoteLine } from "@/app/workspace/settings/_components/settings-ui";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { getErrorMessage } from "@/lib/errors";

const ConfirmDialog = dynamic(() => import("@/app/workspace/pipeline/call-insights/_components/confirm-dialog"));

type SplitMode = FunctionReturnType<typeof api.fathom.review.splitSettings>["mode"];

const MODES: { value: SplitMode; label: string }[] = [
  { value: "manual", label: "A person checks each split" },
  { value: "shadow", label: "Trial: the models check, a person still decides" },
  { value: "auto", label: "The models check; a person only when they disagree" },
];

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/**
 * Who checks where each call starts and ends in a recording that holds
 * several: a person, or three models. Turning the models' answer on or off
 * changes which transcripts meetings show, so both are confirmed first.
 */
export function FathomSplitCard() {
  const settings = useQuery(api.fathom.review.splitSettings, {});
  const setSplitMode = useMutation(api.fathom.review.setSplitMode);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  if (!settings) return <IntegrationCardSkeleton label="Loading recordings with several calls" groups={[3, 2]} />;
  const { mode, trial, waiting } = settings;

  async function save(next: SplitMode) {
    setBusy(true);
    try {
      await setSplitMode({ mode: next, expected: mode });
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn't change who checks the splits."));
    } finally {
      setBusy(false);
    }
  }

  function choose(next: SplitMode) {
    if (next === "auto") {
      setConfirm({
        title: "Let the models split recordings?",
        description:
          "When all three models agree where each call starts and ends, its transcript goes to the meeting without a person checking it. When they disagree, a person checks.",
        note: `${trial.partial ? "Last 30 days, newest checks only" : "Last 30 days"}: the models agreed on ${trial.agreed}, disagreed on ${trial.disagreed} and failed on ${trial.failed}.`,
        confirmLabel: "Let the models split",
        pendingLabel: "Saving…",
        run: async () => {
          await setSplitMode({ mode: next, expected: mode });
        },
      });
    } else if (mode === "auto") {
      setConfirm({
        title: "Stop using the models' splits?",
        description:
          "Transcripts the models split come off their meetings, with what was read from them, until a person checks each call. Splits a person saved stay.",
        confirmLabel: "Stop using them",
        pendingLabel: "Saving…",
        danger: true,
        run: async () => {
          await setSplitMode({ mode: next, expected: mode });
        },
      });
    } else void save(next);
  }

  return (
    <section aria-label="Recordings with several calls" className={CARD}>
      <CardHead title="Recordings with several calls" />
      <div className="flex flex-col gap-2 border-b border-border px-4 py-2.5">
        <NoteLine>
          A closer who stays in one room records several calls in one recording. Each meeting gets its transcript once
          its call&apos;s start and end are checked.
        </NoteLine>
        <RadioGroup
          value={mode}
          onValueChange={(next) => choose(next as SplitMode)}
          disabled={busy}
          aria-label="Who checks each split"
          className="gap-0"
        >
          {MODES.map((option) => (
            <div key={option.value} className="flex gap-2.5 py-1.5">
              <RadioGroupItem value={option.value} id={`${id}-${option.value}`} className="mt-0.5" />
              <Label htmlFor={`${id}-${option.value}`} className="min-w-0 text-sm leading-snug font-normal">
                {option.label}
              </Label>
            </div>
          ))}
        </RadioGroup>
      </div>
      <Facts>
        <Fact
          label={trial.partial ? "Last 30 days, partial" : "Last 30 days"}
          tip="Recordings the three models checked, and whether they agreed on every call's start and end. When there are too many checks to read at once (more than 500), only the newest are counted and this says partial."
        >
          <span className="text-[13px] text-muted-foreground">
            <Count n={trial.agreed} /> agreed · <Count n={trial.disagreed} /> disagreed · <Count n={trial.failed} /> failed
            {waiting > 0 ? (
              <>
                {" "}
                · <Count n={waiting} /> being checked
              </>
            ) : null}
          </span>
        </Fact>
        <Fact
          label="Cost"
          tip={
            trial.partial
              ? "What the newest checks cost. There were more in the last 30 days than are counted here."
              : "What the models' checks cost in the last 30 days."
          }
        >
          <span className={FACT_FIGURE}>{usd.format(trial.spentUsd)}</span>
        </Fact>
      </Facts>
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </section>
  );
}

function Count({ n }: { n: number }) {
  return <span className="font-condensed text-[14px] text-foreground tabular-nums">{n}</span>;
}
